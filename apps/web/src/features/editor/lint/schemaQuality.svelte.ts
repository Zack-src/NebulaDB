import type * as Y from "yjs";
import {
  applyLintFix,
  lintProject,
  validateProject,
  type LintFinding,
  type LintSettings,
  type ValidationIssue,
} from "@nebuladb/dbml-engine";
import { getRefsMap, getTablesMap, type Project, type TableSeedSummary } from "@nebuladb/shared";
import { toast } from "@/components/ui/toast.svelte";
import type { SchemaFinding } from "@/features/editor/dbml/lint";
import { i18n } from "@/i18n/i18n.svelte";
import { lintMessage } from "./lintText";
import { generateId } from "@/utils/id";

const NO_FROZEN_TABLES: ReadonlySet<string> = new Set();
/** One "this table is locked" message per burst of keystrokes, not one per key. */
const LOCKED_EDIT_TOAST_GAP_MS = 3000;

interface SchemaQualityInput {
  project: () => Project | null;
  /** Null for a read-only grant — every write below then does nothing. */
  writeDoc: () => Y.Doc | null;
  canWrite: () => boolean;
  settings: () => LintSettings;
  /** Ids of the tables a lock forbids this user to alter. */
  frozenTableIds: () => ReadonlySet<string>;
  /** The project's seeds as the server last listed them, with the values that overflow their column. */
  seeds?: () => ReadonlyMap<string, TableSeedSummary>;
}

function groupBy(issues: ValidationIssue[], key: "tableId" | "refId"): Map<string, ValidationIssue[]> {
  const map = new Map<string, ValidationIssue[]>();
  for (const issue of issues) {
    const id = issue[key];
    if (!id) continue;
    const list = map.get(id);
    if (list) list.push(issue);
    else map.set(id, [issue]);
  }
  return map;
}

/**
 * What the editor knows about the quality of the live schema, and the few
 * writes that follow from it: the linter's findings (for the problems tab,
 * the canvas badges and the DBML underlines), the structural issues, the
 * tables a lock freezes, the two safe fixes, and the notes the data
 * dictionary edits.
 *
 * Recomputed on every document update — a handful of O(tables + refs) passes,
 * cheap next to the Yjs → Project rebuild that already happens on each change.
 */
export class SchemaQuality {
  constructor(private readonly input: SchemaQualityInput) {}

  private message = (finding: LintFinding) => lintMessage(i18n.t, finding);

  readonly findings = $derived.by((): LintFinding[] => {
    const project = this.input.project();
    return project ? lintProject(project, this.input.settings()) : [];
  });

  /**
   * What the canvas marks on a table: what is structurally wrong, plus the
   * linter's errors and warnings (its `info` findings stay in the problems
   * tab). The missing key is the linter's to report, at the project's level.
   */
  private readonly issues = $derived.by((): ValidationIssue[] => {
    const project = this.input.project();
    if (!project) return [];
    const structural = validateProject(project).filter((issue) => issue.code !== "no-primary-key");
    const conventions = this.findings
      .filter((finding) => finding.severity !== "info")
      .map((finding) => ({
        severity: finding.severity as ValidationIssue["severity"],
        message: this.message(finding),
        tableId: finding.tableId,
      }));
    return [...structural, ...conventions];
  });
  readonly issuesByTable = $derived(groupBy(this.issues, "tableId"));
  readonly issuesByRef = $derived(groupBy(this.issues, "refId"));

  /** The same findings — `info` included — underlined in the DBML buffer. */
  readonly dbmlFindings = $derived.by((): SchemaFinding[] => [
    ...this.findings.map((finding) => ({
      severity: finding.severity,
      message: this.message(finding),
      tableName: finding.tableName,
      fieldName: finding.fieldName,
    })),
    ...this.seedFindings,
  ]);

  /** A warning on each column whose initial data does not fit the length the column declares. */
  private readonly seedFindings = $derived.by((): SchemaFinding[] => {
    const seeds = this.input.seeds?.();
    if (!seeds) return [];
    return [...seeds.values()].flatMap((seed) => [
      ...(seed.overflows ?? []).map((overflow): SchemaFinding => ({
        severity: "warning",
        message: i18n.t("seeds.overflowFinding", {
          table: seed.tableName,
          column: overflow.column,
          limit: overflow.limit,
          longest: overflow.longest,
          count: overflow.count,
        }),
        tableName: seed.tableName,
        fieldName: overflow.column,
      })),
      ...(seed.references ?? []).map((reference): SchemaFinding => ({
        severity: "warning",
        message: i18n.t(reference.parentSeeded ? "seeds.referenceFinding" : "seeds.referenceUnseededFinding", {
          table: seed.tableName,
          column: reference.column,
          parent: reference.parent,
          count: reference.missing,
        }),
        tableName: seed.tableName,
        fieldName: reference.column,
      })),
    ]);
  });

  /** Lower-case names of the tables whose lock binds this user: their DBML blocks refuse edits. */
  readonly frozenTableNames = $derived.by((): ReadonlySet<string> => {
    const frozen = this.input.frozenTableIds();
    const project = this.input.project();
    if (frozen.size === 0 || !project) return NO_FROZEN_TABLES;
    return new Set(project.tables.filter((table) => frozen.has(table.id)).map((table) => table.name.toLowerCase()));
  });

  private lastLockedEditToast = 0;
  tellLockedEdit = (tableName: string): void => {
    if (Date.now() - this.lastLockedEditToast < LOCKED_EDIT_TOAST_GAP_MS) return;
    this.lastLockedEditToast = Date.now();
    toast.warning(i18n.t("locks.dbmlLocked", { table: tableName }));
  };

  /** `edit` on the project, and no lock that binds this user on the table — notes and fixes are schema edits. */
  canEditTable = (tableId: string): boolean => this.input.canWrite() && !this.input.frozenTableIds().has(tableId);

  /** Applies one of the linter's safe fixes — one change to the document, so one undo step. */
  fix = (finding: LintFinding): void => {
    const project = this.input.project();
    const doc = this.input.writeDoc();
    if (!project || !doc) return;
    const fixed = applyLintFix(project, finding, generateId);
    if (!fixed) return;
    const changedTable = fixed.tables.find((table) => table.id === finding.tableId);
    const originalTable = project.tables.find((table) => table.id === finding.tableId);
    doc.transact(() => {
      if (changedTable && changedTable !== originalTable) getTablesMap(doc).set(changedTable.id, changedTable);
      // `fk-missing` adds a relation, not a column: the table is untouched, the refs map is not.
      const refs = getRefsMap(doc);
      for (const ref of fixed.refs) {
        if (!project.refs.some((existing) => existing.id === ref.id)) refs.set(ref.id, ref);
      }
    });
  };

  saveTableNote = (tableId: string, note: string | undefined): void => {
    const table = this.input.project()?.tables.find((candidate) => candidate.id === tableId);
    const doc = this.input.writeDoc();
    if (table && doc && table.note !== note) getTablesMap(doc).set(tableId, { ...table, note });
  };

  saveFieldNote = (tableId: string, fieldId: string, note: string | undefined): void => {
    const table = this.input.project()?.tables.find((candidate) => candidate.id === tableId);
    const doc = this.input.writeDoc();
    if (!table || !doc || table.fields.find((field) => field.id === fieldId)?.note === note) return;
    getTablesMap(doc).set(tableId, {
      ...table,
      fields: table.fields.map((field) => (field.id === fieldId ? { ...field, note } : field)),
    });
  };
}
