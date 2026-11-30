import type { Field, Project, Table } from "@nebuladb/shared";
import { parseNote, type DataClassification } from "./dictionary.js";
import { withoutVariables } from "./variables.js";

// Zero `@dbml/core` import, like validate.ts: the editor runs this on every
// change and the server runs the very same function before a deployment.

/**
 * Schema linter: conventions a team chose, as opposed to `validateProject`,
 * which reports what is structurally broken whatever the team thinks.
 *
 * A rule has a level per profile; a project picks a profile, may override
 * single rules, and may except a table from a rule — in its settings or with
 * `lint-ignore: rule-id` in the table's note, which travels with the DBML.
 */
export const LINT_RULES = [
  "pk-required",
  "fk-indexed",
  "naming-snake-case",
  "varchar-length",
  "timestamps",
  "no-float-money",
  "table-description",
  "forbidden-type",
  "required-column",
  "column-description",
  "personal-data-class",
  "fk-on-delete",
  "fk-nullable",
  "fk-missing",
  "date-as-text",
  "secret-in-clear",
  "unbounded-text",
  "mixed-date-types",
] as const;

export type LintRuleId = (typeof LINT_RULES)[number];
/** A rule written by an administrator rather than built in: `custom:<its id>`. */
export type CustomLintRuleKey = `custom:${string}`;
export type LintRuleKey = LintRuleId | CustomLintRuleKey;
export type LintSeverity = "info" | "warning" | "error";
export type LintLevel = LintSeverity | "off";
export const LINT_LEVELS: readonly LintLevel[] = ["off", "info", "warning", "error"];

export const LINT_PROFILES = ["relaxed", "standard", "strict", "custom"] as const;
export type LintProfile = (typeof LINT_PROFILES)[number];

const PROFILE_LEVELS: Record<Exclude<LintProfile, "custom">, Record<LintRuleId, LintLevel>> = {
  relaxed: {
    "pk-required": "warning",
    "fk-indexed": "info",
    "naming-snake-case": "off",
    "varchar-length": "off",
    timestamps: "off",
    "no-float-money": "warning",
    "table-description": "off",
    "forbidden-type": "warning",
    "required-column": "info",
    "column-description": "off",
    "personal-data-class": "off",
    "fk-on-delete": "off",
    "fk-nullable": "off",
    "fk-missing": "off",
    "date-as-text": "off",
    "secret-in-clear": "off",
    "unbounded-text": "off",
    "mixed-date-types": "off",
  },
  standard: {
    "pk-required": "warning",
    "fk-indexed": "warning",
    "naming-snake-case": "warning",
    "varchar-length": "info",
    timestamps: "info",
    "no-float-money": "warning",
    "table-description": "info",
    "forbidden-type": "error",
    "required-column": "warning",
    "column-description": "off",
    "personal-data-class": "warning",
    "fk-on-delete": "off",
    "fk-nullable": "warning",
    "fk-missing": "info",
    "date-as-text": "warning",
    "secret-in-clear": "warning",
    "unbounded-text": "info",
    "mixed-date-types": "info",
  },
  strict: {
    "pk-required": "error",
    "fk-indexed": "error",
    "naming-snake-case": "error",
    "varchar-length": "warning",
    timestamps: "warning",
    "no-float-money": "error",
    "table-description": "warning",
    "forbidden-type": "error",
    "required-column": "error",
    "column-description": "info",
    "personal-data-class": "error",
    "fk-on-delete": "info",
    "fk-nullable": "warning",
    "fk-missing": "info",
    "date-as-text": "error",
    "secret-in-clear": "error",
    "unbounded-text": "warning",
    "mixed-date-types": "warning",
  },
};

/**
 * A rule an administrator declares instead of coding it: names of tables or
 * columns that must (or must not) match a pattern. Declarative on purpose —
 * a setting never runs code. Patterns are case-insensitive regular
 * expressions run against one name (255 characters at most), so a pathological
 * pattern can only cost so much; they are also capped in length.
 */
export interface CustomLintRule {
  /** Slug, unique in one set of settings; the rule's key is `custom:<id>`. */
  id: string;
  /** The title shown in the problems panel. */
  label: string;
  target: "table" | "column";
  /** Limits the rule to tables whose name matches. Absent: every table. */
  appliesTo?: string;
  must: "match" | "not-match";
  pattern: string;
  level: LintLevel;
  /** Template with `{table}` and `{column}`; the label when absent. */
  message?: string;
}

/** One table excepted from one rule. Keyed by table id (stable across renames); the name is what the list shows. */
export interface LintIgnore {
  ruleId: LintRuleKey;
  tableId: string;
  tableName: string;
}

export interface LintSettings {
  profile: LintProfile;
  /** Levels that differ from the profile's (the base of `custom` is `standard`). */
  rules: Partial<Record<LintRuleId, LintLevel>>;
  ignores: LintIgnore[];
  /** Column types no table may use — the `forbidden-type` rule (base type, case-insensitive). */
  forbiddenTypes: string[];
  /** Columns every table must have — the `required-column` rule. */
  requiredColumns: string[];
  /** Refuse a deployment while a finding of level `error` is open. */
  blockDeployment: boolean;
  /** Rules written for this set of settings (at most `MAX_CUSTOM_RULES`). */
  customRules: CustomLintRule[];
}

export const DEFAULT_LINT_SETTINGS: LintSettings = {
  profile: "standard",
  rules: {},
  ignores: [],
  forbiddenTypes: [],
  requiredColumns: [],
  blockDeployment: false,
  customRules: [],
};

export interface LintFinding {
  ruleId: LintRuleKey;
  severity: LintSeverity;
  tableId: string;
  tableName: string;
  fieldId?: string;
  fieldName?: string;
  /** English, for the API and logs; the editor builds its own text from `ruleId` and `params`. */
  message: string;
  params: Record<string, string>;
  /** `applyLintFix` knows a change that settles it without a decision to take. */
  fixable: boolean;
}

const MAX_LIST = 50;
const MAX_IGNORES = 500;
const MAX_NAME = 128;
export const MAX_CUSTOM_RULES = 20;
const MAX_PATTERN = 200;
const MAX_LABEL = 80;
const MAX_MESSAGE = 200;
const CUSTOM_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Compiles an administrator's pattern; `null` when it is not a valid regular expression or is too long. */
export function compileLintPattern(pattern: string): RegExp | null {
  if (pattern.length === 0 || pattern.length > MAX_PATTERN) return null;
  try {
    return new RegExp(pattern, "i");
  } catch {
    return null;
  }
}

/** `null` when `raw` is not a usable list of custom rules. */
function parseCustomRules(raw: unknown): CustomLintRule[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_CUSTOM_RULES) return null;
  const rules: CustomLintRule[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const rule = (item ?? {}) as Record<string, unknown>;
    if (typeof rule.id !== "string" || !CUSTOM_ID.test(rule.id) || seen.has(rule.id)) return null;
    seen.add(rule.id);
    if (typeof rule.label !== "string" || !rule.label.trim() || rule.label.length > MAX_LABEL) return null;
    if (rule.target !== "table" && rule.target !== "column") return null;
    if (rule.must !== "match" && rule.must !== "not-match") return null;
    if (typeof rule.pattern !== "string" || !compileLintPattern(rule.pattern)) return null;
    if (!LINT_LEVELS.includes(rule.level as LintLevel)) return null;
    let appliesTo: string | undefined;
    if (rule.appliesTo !== undefined && rule.appliesTo !== "") {
      if (typeof rule.appliesTo !== "string" || !compileLintPattern(rule.appliesTo)) return null;
      appliesTo = rule.appliesTo;
    }
    let message: string | undefined;
    if (rule.message !== undefined && rule.message !== "") {
      if (typeof rule.message !== "string" || rule.message.length > MAX_MESSAGE) return null;
      message = rule.message;
    }
    rules.push({
      id: rule.id,
      label: rule.label.trim(),
      target: rule.target,
      ...(appliesTo ? { appliesTo } : {}),
      must: rule.must,
      pattern: rule.pattern,
      level: rule.level as LintLevel,
      ...(message ? { message } : {}),
    });
  }
  return rules;
}

const isRuleKey = (value: unknown): value is LintRuleKey =>
  typeof value === "string" &&
  (LINT_RULES.includes(value as LintRuleId) || /^custom:[a-z0-9][a-z0-9-]{0,39}$/.test(value));

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_LIST &&
    value.every((item) => typeof item === "string" && item.trim().length > 0 && item.length <= MAX_NAME)
  );
}

const uniqueTrimmed = (list: string[]) => [...new Set(list.map((item) => item.trim()))];

/** Checks settings that came from outside (a request body, a stored row); `null` when they are not settings. */
export function parseLintSettings(raw: unknown): LintSettings | null {
  if (!raw || typeof raw !== "object") return null;
  const body = raw as Record<string, unknown>;
  if (!LINT_PROFILES.includes(body.profile as LintProfile)) return null;

  const rules: Partial<Record<LintRuleId, LintLevel>> = {};
  const rawRules = body.rules ?? {};
  if (typeof rawRules !== "object" || rawRules === null || Array.isArray(rawRules)) return null;
  for (const [ruleId, level] of Object.entries(rawRules)) {
    if (!LINT_RULES.includes(ruleId as LintRuleId) || !LINT_LEVELS.includes(level as LintLevel)) return null;
    rules[ruleId as LintRuleId] = level as LintLevel;
  }

  const rawIgnores = body.ignores ?? [];
  if (!Array.isArray(rawIgnores) || rawIgnores.length > MAX_IGNORES) return null;
  const ignores = new Map<string, LintIgnore>();
  for (const item of rawIgnores) {
    const entry = (item ?? {}) as Record<string, unknown>;
    if (!isRuleKey(entry.ruleId)) return null;
    if (typeof entry.tableId !== "string" || !entry.tableId || entry.tableId.length > MAX_NAME) return null;
    if (typeof entry.tableName !== "string" || entry.tableName.length > MAX_NAME) return null;
    ignores.set(`${entry.ruleId}:${entry.tableId}`, {
      ruleId: entry.ruleId,
      tableId: entry.tableId,
      tableName: entry.tableName,
    });
  }

  const forbiddenTypes = body.forbiddenTypes ?? [];
  const requiredColumns = body.requiredColumns ?? [];
  if (!isStringList(forbiddenTypes) || !isStringList(requiredColumns)) return null;
  if (body.blockDeployment !== undefined && typeof body.blockDeployment !== "boolean") return null;
  const customRules = parseCustomRules(body.customRules);
  if (!customRules) return null;

  return {
    profile: body.profile as LintProfile,
    rules,
    ignores: [...ignores.values()],
    forbiddenTypes: uniqueTrimmed(forbiddenTypes),
    requiredColumns: uniqueTrimmed(requiredColumns),
    blockDeployment: body.blockDeployment === true,
    customRules,
  };
}

/** The level each rule runs at: the profile's, then the project's own overrides. */
export function resolveLintLevels(settings: LintSettings): Record<LintRuleId, LintLevel> {
  const base = PROFILE_LEVELS[settings.profile === "custom" ? "standard" : settings.profile];
  return { ...base, ...settings.rules };
}

/** `decimal(10,2)` -> `decimal`, `varchar[]` -> `varchar`. */
function baseType(type: string): string {
  return type.replace(/\(.*$/, "").replace(/\[\]$/, "").trim().toLowerCase();
}

const SNAKE_CASE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const UNSIZED_TEXT_TYPES = new Set(["varchar", "nvarchar", "varchar2", "nvarchar2", "character varying"]);
const FLOAT_TYPES = new Set(["float", "float4", "float8", "real", "double", "double precision", "binary_float"]);
const MONEY_NAME =
  /(^|_)(price|amount|total|subtotal|cost|balance|salary|fee|tax|vat|montant|prix|solde|tarif|tva)(_|$)/i;
const TIMESTAMP_COLUMNS = ["created_at", "updated_at"];
const IGNORE_NOTE = /lint-ignore:[ \t]*([a-z0-9, \t:-]+)/gi;

/** Text-ish types, for the rules that ask what a value is stored as. */
const TEXT_TYPES = new Set([
  "text",
  "ntext",
  "tinytext",
  "mediumtext",
  "longtext",
  "clob",
  "nclob",
  "string",
  "citext",
  "varchar",
  "nvarchar",
  "varchar2",
  "nvarchar2",
  "character varying",
  "char",
  "nchar",
  "bpchar",
]);
/** Types with no length at all — the `unbounded-text` rule's target. */
const UNBOUNDED_TEXT_TYPES = new Set(["text", "ntext", "tinytext", "mediumtext", "longtext", "clob", "nclob", "string", "citext"]);
const MAX_LENGTH_TEXT = /^(n?varchar2?|n?char|character varying)\s*\(\s*max\s*\)$/i;
/** A column whose name says it holds a name, code or label: `text` is a poor choice for those. */
const NAME_LIKE_COLUMN =
  /(^|_)(name|code|label|token|slug|title|email|login|username|reference|ref|nom|libelle|identifiant|cle|key)(_|$)/i;
/** A column whose name says it holds a date or time, whatever its type says. */
const DATE_LIKE_COLUMN =
  /(^|_)(date|time|timestamp|datetime|jour|debut|fin|start|end|created|updated|deleted|published|expires|expiry|birth|naissance|echeance|due)(_|$)/i;
/** A column whose name says it holds a credential. */
const SECRET_COLUMN =
  /(^|_)(password|passwd|pwd|secret|token|api_?key|access_?key|private_?key|client_?secret|credential|credentials|mot_de_passe|bearer)(_|$)/i;
/** … unless its name says it is already hashed or encrypted. */
const HASHED_SECRET_COLUMN =
  /(^|_)(hash|hashed|digest|encrypted|cipher|ciphered|salt|sha\d*|bcrypt|argon\d*|scrypt|pbkdf\d*)(_|$)/i;

/** The family a date/time type belongs to, or `null` for anything else. Two spellings of one family are not "mixed". */
function dateFamily(type: string): string | null {
  const base = baseType(type);
  if (base === "date") return "date";
  if (base === "time" || base === "timetz" || base === "time with time zone" || base === "time without time zone")
    return "time";
  if (base === "datetime" || base === "smalldatetime") return "datetime";
  if (base === "datetime2") return "datetime2";
  if (base === "datetimeoffset") return "datetimeoffset";
  if (base === "timestamp" || base === "timestamp without time zone") return "timestamp";
  if (base === "timestamptz" || base === "timestamp with time zone") return "timestamptz";
  return null;
}

/** The single column a table's primary key is, whether declared on the field or as a one-column index. */
function primaryKeyField(table: Table): Field | null {
  const flagged = table.fields.filter((field) => field.pk);
  if (flagged.length === 1) return flagged[0]!;
  const index = table.indexes.find((candidate) => candidate.pk && candidate.fieldIds.length === 1);
  return index ? (table.fields.find((field) => field.id === index.fieldIds[0]) ?? null) : null;
}

/** `customer_id` and `id_customer` both name `customer`; anything else is not an obvious foreign key. */
function foreignKeyTargetName(fieldName: string): string | null {
  const lower = fieldName.toLowerCase();
  const match = /^(.+)_id$/.exec(lower) ?? /^id_(.+)$/.exec(lower);
  return match?.[1] ? match[1] : null;
}

/** The spellings a table's name may take for a column named after it: `customers`, `customer`, `categories`, `category`. */
function nameForms(name: string): string[] {
  const lower = name.toLowerCase();
  const forms = new Set([lower]);
  if (lower.endsWith("ies")) forms.add(`${lower.slice(0, -3)}y`);
  if (lower.endsWith("es")) forms.add(lower.slice(0, -2));
  if (lower.endsWith("s")) forms.add(lower.slice(0, -1));
  return [...forms];
}

/** Rules a table's own note excepts it from: `lint-ignore: pk-required, timestamps` (or `all`). */
function rulesIgnoredByNote(table: Table): Set<string> {
  const ignored = new Set<string>();
  for (const match of (table.note ?? "").matchAll(IGNORE_NOTE)) {
    for (const ruleId of match[1].split(/[\s,]+/)) if (ruleId) ignored.add(ruleId.toLowerCase());
  }
  return ignored;
}

const hasPrimaryKey = (table: Table) => table.fields.some((f) => f.pk) || table.indexes.some((idx) => idx.pk);
const hasColumn = (table: Table, name: string) => table.fields.some((f) => f.name.toLowerCase() === name.toLowerCase());

/** A lookup on this column can use an index: it is the key, unique, or the first column of an index. */
function isIndexed(table: Table, field: Field): boolean {
  return Boolean(field.pk || field.unique) || table.indexes.some((idx) => idx.fieldIds[0] === field.id);
}

/** Columns whose name says what they are: the description rule does not ask for one. */
const isSelfExplanatory = (field: Field) =>
  (field.pk && field.name.toLowerCase() === "id") || TIMESTAMP_COLUMNS.includes(field.name.toLowerCase());

/** `personal` and `sensitive` are the classes a table has to announce. */
const isPersonal = (classification?: DataClassification) =>
  classification === "personal" || classification === "sensitive";

/** Built-in rules in their declared order, custom ones after them. */
const ruleOrder = (ruleId: LintRuleKey) => {
  const index = LINT_RULES.indexOf(ruleId as LintRuleId);
  return index < 0 ? LINT_RULES.length : index;
};

const SEVERITY_ORDER: Record<LintSeverity, number> = { error: 0, warning: 1, info: 2 };

interface CompiledCustomRule {
  rule: CustomLintRule;
  pattern: RegExp;
  appliesTo?: RegExp;
}

/** Custom rules compiled once; one that is off, or no longer compiles (a hand-edited row), is skipped, not fatal. */
function compileCustomRules(rules: CustomLintRule[]): CompiledCustomRule[] {
  const compiled: CompiledCustomRule[] = [];
  for (const rule of rules) {
    if (rule.level === "off") continue;
    const pattern = compileLintPattern(rule.pattern);
    const appliesTo = rule.appliesTo ? compileLintPattern(rule.appliesTo) : null;
    if (!pattern || (rule.appliesTo && !appliesTo)) continue;
    compiled.push({ rule, pattern, appliesTo: appliesTo ?? undefined });
  }
  return compiled;
}

/** What the custom rules find in one table; `excepted` says whether a rule's key is silenced for this table. */
function customRuleFindings(
  table: Table,
  rules: CompiledCustomRule[],
  excepted: (key: CustomLintRuleKey) => boolean,
): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const { rule, pattern, appliesTo } of rules) {
    if (appliesTo && !appliesTo.test(table.name)) continue;
    const key: CustomLintRuleKey = `custom:${rule.id}`;
    if (excepted(key)) continue;
    for (const field of rule.target === "table" ? [undefined] : table.fields) {
      if (pattern.test(field ? field.name : table.name) === (rule.must === "match")) continue;
      findings.push({
        ruleId: key,
        severity: rule.level as LintSeverity,
        tableId: table.id,
        tableName: table.name,
        fieldId: field?.id,
        fieldName: field?.name,
        message: (rule.message ?? rule.label)
          .replaceAll("{table}", table.name)
          .replaceAll("{column}", field?.name ?? ""),
        params: { table: table.name, ...(field ? { column: field.name } : {}), label: rule.label },
        fixable: false,
      });
    }
  }
  return findings;
}

/** Every finding of the rules that are on, most severe first, then by table and rule. */
export function lintProject(project: Project, settings: LintSettings = DEFAULT_LINT_SETTINGS): LintFinding[] {
  const levels = resolveLintLevels(settings);
  const ignoredInSettings = new Set(settings.ignores.map((ignore) => `${ignore.ruleId}:${ignore.tableId}`));
  const forbidden = new Set(settings.forbiddenTypes.map((type) => baseType(type)));
  const findings: LintFinding[] = [];
  const customRules = compileCustomRules(settings.customRules);

  const foreignKeysByTable = new Map<string, Set<string>>();
  // Foreign-key columns whose relation does not say what deleting the referenced row does.
  const withoutOnDelete = new Map<string, Set<string>>();
  for (const ref of project.refs) {
    const set = foreignKeysByTable.get(ref.from.tableId) ?? new Set<string>();
    set.add(ref.from.fieldId);
    foreignKeysByTable.set(ref.from.tableId, set);
    if (!ref.onDelete) {
      const undecided = withoutOnDelete.get(ref.from.tableId) ?? new Set<string>();
      undecided.add(ref.from.fieldId);
      withoutOnDelete.set(ref.from.tableId, undecided);
    }
  }

  const pushFinding = (
    table: Table,
    ruleId: LintRuleId,
    message: string,
    params: Record<string, string> = {},
    extra: { field?: Field; fixable?: boolean } = {},
  ) => {
    const level = levels[ruleId];
    if (level === "off") return;
    const ignoredInNote = rulesIgnoredByNote(table);
    if (ignoredInNote.has(ruleId) || ignoredInNote.has("all")) return;
    if (ignoredInSettings.has(`${ruleId}:${table.id}`)) return;
    findings.push({
      ruleId,
      severity: level,
      tableId: table.id,
      tableName: table.name,
      fieldId: extra.field?.id,
      fieldName: extra.field?.name,
      message,
      params: { table: table.name, ...(extra.field ? { column: extra.field.name } : {}), ...params },
      fixable: extra.fixable ?? false,
    });
  };

  // Columns that already carry a relation: the `fk-missing` rule only looks at the others.
  const refsFromField = new Set(project.refs.map((ref) => `${ref.from.tableId}.${ref.from.fieldId}`));

  for (const table of project.tables) {
    const report = (
      ruleId: LintRuleId,
      message: string,
      params: Record<string, string> = {},
      extra: { field?: Field; fixable?: boolean } = {},
    ) => pushFinding(table, ruleId, message, params, extra);

    if (!hasPrimaryKey(table)) {
      report("pk-required", `Table "${table.name}" has no primary key`, {}, { fixable: !hasColumn(table, "id") });
    }

    for (const fieldId of foreignKeysByTable.get(table.id) ?? []) {
      const field = table.fields.find((f) => f.id === fieldId);
      if (field && !isIndexed(table, field)) {
        report("fk-indexed", `Foreign key "${table.name}.${field.name}" has no index`, {}, { field, fixable: true });
      }
    }

    for (const fieldId of withoutOnDelete.get(table.id) ?? []) {
      const field = table.fields.find((f) => f.id === fieldId);
      if (field) {
        report(
          "fk-on-delete",
          `Foreign key "${table.name}.${field.name}" does not say what a delete does`,
          {},
          { field },
        );
      }
    }

    // A `{{variable}}` in a table's name is filled in per stage: the rule looks at what is written around it.
    if (!SNAKE_CASE.test(withoutVariables(table.name) || "x")) {
      report("naming-snake-case", `Table name "${table.name}" is not snake_case`, { name: table.name });
    }

    for (const field of table.fields) {
      const type = baseType(field.type);
      if (!SNAKE_CASE.test(field.name)) {
        report(
          "naming-snake-case",
          `Column name "${table.name}.${field.name}" is not snake_case`,
          { name: field.name },
          { field },
        );
      }
      if (UNSIZED_TEXT_TYPES.has(type) && !field.type.includes("(")) {
        report(
          "varchar-length",
          `"${table.name}.${field.name}" is ${field.type} without a length`,
          { type: field.type },
          { field },
        );
      }
      if (FLOAT_TYPES.has(type) && MONEY_NAME.test(field.name)) {
        report(
          "no-float-money",
          `"${table.name}.${field.name}" holds an amount as ${field.type} — use a decimal type`,
          { type: field.type },
          { field },
        );
      }
      if (forbidden.has(type)) {
        report(
          "forbidden-type",
          `"${table.name}.${field.name}" uses the forbidden type ${field.type}`,
          { type: field.type },
          { field },
        );
      }

      // A foreign key nobody can leave empty is a modelling decision; one that can be NULL usually is not.
      if (foreignKeysByTable.get(table.id)?.has(field.id) && !field.notNull && !field.pk) {
        report(
          "fk-nullable",
          `Foreign key "${table.name}.${field.name}" is nullable`,
          {},
          { field },
        );
      }

      // The name says "date" but the type stores text: sorting, ranges and validation all suffer.
      if (TEXT_TYPES.has(type) && DATE_LIKE_COLUMN.test(field.name)) {
        report(
          "date-as-text",
          `"${table.name}.${field.name}" looks like a date but is stored as ${field.type}`,
          { type: field.type },
          { field },
        );
      }

      // A credential column that is neither hashed nor encrypted stores the secret in clear.
      if (TEXT_TYPES.has(type) && SECRET_COLUMN.test(field.name) && !HASHED_SECRET_COLUMN.test(field.name)) {
        report(
          "secret-in-clear",
          `"${table.name}.${field.name}" looks like a credential stored in clear`,
          { type: field.type },
          { field },
        );
      }

      // A name, code or label in an unbounded text column: no length to enforce, no index that stays small.
      if (
        NAME_LIKE_COLUMN.test(field.name) &&
        (UNBOUNDED_TEXT_TYPES.has(type) || MAX_LENGTH_TEXT.test(field.type.trim()))
      ) {
        report(
          "unbounded-text",
          `"${table.name}.${field.name}" is ${field.type} without a bounded length`,
          { type: field.type },
          { field },
        );
      }
    }

    const missingTimestamps = TIMESTAMP_COLUMNS.filter((name) => !hasColumn(table, name));
    if (missingTimestamps.length > 0) {
      report("timestamps", `Table "${table.name}" has no ${missingTimestamps.join(" / ")} column`, {
        columns: missingTimestamps.join(", "),
      });
    }

    // Neither the linter's own annotation nor the dictionary's (`[owner: …]`) says what the table is.
    if (!parseNote(table.note).description.replace(IGNORE_NOTE, "").trim()) {
      report("table-description", `Table "${table.name}" has no description`);
    }

    const undescribed = table.fields.filter((field) => !isSelfExplanatory(field) && !parseNote(field.note).description);
    if (undescribed.length > 0) {
      const names = undescribed.map((field) => field.name).join(", ");
      report("column-description", `Table "${table.name}" has column(s) without a description: ${names}`, {
        columns: names,
        count: String(undescribed.length),
      });
    }

    if (!isPersonal(parseNote(table.note).classification)) {
      for (const field of table.fields) {
        const classification = parseNote(field.note).classification;
        if (isPersonal(classification)) {
          report(
            "personal-data-class",
            `"${table.name}.${field.name}" is ${classification} data in a table not classified as such`,
            { classification: classification ?? "" },
            { field },
          );
        }
      }
    }

    const missingRequired = settings.requiredColumns.filter((name) => !hasColumn(table, name));
    if (missingRequired.length > 0) {
      report("required-column", `Table "${table.name}" lacks the required column(s) ${missingRequired.join(", ")}`, {
        columns: missingRequired.join(", "),
      });
    }

    findings.push(
      ...customRuleFindings(
        table,
        customRules,
        (key) =>
          rulesIgnoredByNote(table).has(key) ||
          rulesIgnoredByNote(table).has("all") ||
          ignoredInSettings.has(`${key}:${table.id}`),
      ),
    );
  }

  // A project that spells its dates two ways makes every comparison and every report a guess.
  if (levels["mixed-date-types"] !== "off") {
    const dated = project.tables.flatMap((table) =>
      table.fields.flatMap((field) => {
        const family = dateFamily(field.type);
        return family ? [{ table, field, family }] : [];
      }),
    );
    if (dated.length > 1) {
      const counts = new Map<string, number>();
      for (const { family } of dated) counts.set(family, (counts.get(family) ?? 0) + 1);
      if (counts.size > 1) {
        const [most] = [...counts.entries()].sort((a, b) => b[1] - a[1]);
        for (const { table, field, family } of dated) {
          if (family === most![0]) continue;
          pushFinding(
            table,
            "mixed-date-types",
            `"${table.name}.${field.name}" uses ${field.type} while the project mostly uses ${most![0]}`,
            { type: field.type, family, most: most![0] },
            { field },
          );
        }
      }
    }
  }

  // A column named like a foreign key, with no relation: the most common way a schema silently loses a join.
  if (levels["fk-missing"] !== "off") {
    for (const table of project.tables) {
      for (const field of table.fields) {
        if (field.pk || refsFromField.has(`${table.id}.${field.id}`)) continue;
        const targetName = foreignKeyTargetName(field.name);
        if (!targetName) continue;
        const forms = new Set(nameForms(targetName));
        const candidates = project.tables.filter((candidate) => nameForms(candidate.name).some((form) => forms.has(form)));
        if (candidates.length !== 1) continue;
        const target = candidates[0]!;
        const key = primaryKeyField(target);
        if (!key) continue;
        pushFinding(
          table,
          "fk-missing",
          `"${table.name}.${field.name}" looks like a foreign key to ${target.name}, but no relation says so`,
          { targetTable: target.name, targetColumn: key.name, targetTableId: target.id, targetFieldId: key.id },
          { field, fixable: true },
        );
      }
    }
  }

  return findings.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.tableName.localeCompare(b.tableName) ||
      ruleOrder(a.ruleId) - ruleOrder(b.ruleId) ||
      a.ruleId.localeCompare(b.ruleId),
  );
}

export interface LintSummary {
  error: number;
  warning: number;
  info: number;
}

export function summarizeLint(findings: LintFinding[]): LintSummary {
  const summary: LintSummary = { error: 0, warning: 0, info: 0 };
  for (const finding of findings) summary[finding.severity] += 1;
  return summary;
}

/**
 * The project with one finding settled, or `null` when the finding has no
 * safe fix (or no longer applies). Only the changes that need no decision:
 * an `id` key on a table that has neither a key nor an `id` column, a plain
 * index on a foreign-key column, and the relation a `*_id` column with no
 * `Ref` obviously carries.
 */
export function applyLintFix(project: Project, finding: LintFinding, newId: () => string): Project | null {
  const table = project.tables.find((t) => t.id === finding.tableId);
  if (!table) return null;

  if (finding.ruleId === "fk-missing") {
    const field = table.fields.find((f) => f.id === finding.fieldId);
    const target = project.tables.find((t) => t.id === finding.params.targetTableId);
    const targetField = target?.fields.find((f) => f.id === finding.params.targetFieldId);
    if (!field || !target || !targetField) return null;
    if (project.refs.some((ref) => ref.from.tableId === table.id && ref.from.fieldId === field.id)) return null;
    return {
      ...project,
      refs: [
        ...project.refs,
        {
          id: newId(),
          from: { tableId: table.id, fieldId: field.id },
          to: { tableId: target.id, fieldId: targetField.id },
          cardinality: "one-to-many",
        },
      ],
    };
  }

  let fixed: Table;
  if (finding.ruleId === "pk-required") {
    if (hasPrimaryKey(table) || hasColumn(table, "id")) return null;
    const id: Field = { id: newId(), name: "id", type: "integer", pk: true, increment: true };
    fixed = { ...table, fields: [id, ...table.fields] };
  } else if (finding.ruleId === "fk-indexed") {
    const field = table.fields.find((f) => f.id === finding.fieldId);
    if (!field || isIndexed(table, field)) return null;
    fixed = { ...table, indexes: [...table.indexes, { id: newId(), fieldIds: [field.id] }] };
  } else {
    return null;
  }
  return { ...project, tables: project.tables.map((t) => (t.id === table.id ? fixed : t)) };
}

/**
 * The project with a plain index on `columns` (field names, case-insensitive) added to the table
 * called `tableName` — the same change as the foreign-key fix, for an index suggested from the
 * statements actually run. `null` when the table or a column is not in the schema, or an index
 * already starts with these columns.
 */
export function addSuggestedIndex(
  project: Project,
  tableName: string,
  columns: string[],
  newId: () => string,
  schemaName?: string | null,
): Project | null {
  const lower = (name: string) => name.toLowerCase();
  const matching = project.tables.filter(
    (t) =>
      lower(t.name) === lower(tableName) && (!schemaName || !t.schemaName || lower(t.schemaName) === lower(schemaName)),
  );
  if (matching.length !== 1 || columns.length === 0) return null;
  const table = matching[0];
  const fieldIds: string[] = [];
  for (const column of columns) {
    const field = table.fields.find((f) => lower(f.name) === lower(column));
    if (!field) return null;
    fieldIds.push(field.id);
  }
  const covered =
    (fieldIds.length === 1 &&
      isIndexed(
        table,
        table.fields.find((f) => f.id === fieldIds[0])!,
      )) ||
    table.indexes.some((idx) => fieldIds.every((id, i) => idx.fieldIds[i] === id));
  if (covered) return null;
  const fixed: Table = { ...table, indexes: [...table.indexes, { id: newId(), fieldIds }] };
  return { ...project, tables: project.tables.map((t) => (t.id === table.id ? fixed : t)) };
}
