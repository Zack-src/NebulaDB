<script lang="ts" module>
    /**
     * Above this many tables, every table renders at "compact" until this viewer asks for more in
     * the detail menu: a display override only, never written to the doc (`renderProject` is
     * touched, `liveProject` keeps each table's real setting). "Full" means every field row plus
     * four handles per table, which at 500 tables dominated selection-drag time. The threshold is
     * a guess, not a measured knee.
     */
  const RENDER_LOD_TABLE_THRESHOLD = 150;

  /** Whether this viewer asked for columns on this project despite its size. Per browser. */
  const detailChoiceKey = (projectId: string) => `nebuladb:large-schema-detail:${projectId}`;
  function readDetailChoice(projectId: string): boolean {
    try {
      return localStorage.getItem(detailChoiceKey(projectId)) === "1";
    } catch {
      return false;
    }
  }
  function writeDetailChoice(projectId: string, detailed: boolean): void {
    try {
      if (detailed) localStorage.setItem(detailChoiceKey(projectId), "1");
      else localStorage.removeItem(detailChoiceKey(projectId));
    } catch {
      // Storage refused: the choice lasts until the page is left.
    }
  }

  function sameIds(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
</script>

<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { SvelteFlowProvider } from "@xyflow/svelte";
  import {
    getMetaMap,
    type Project,
    type ServerNotice,
    type Table,
  } from "@nebuladb/shared";
  import { toast } from "@/components/ui/toast.svelte";
  import { TableLocksState } from "@/features/editor/locks/tableLocks.svelte";
  import { SeedsState } from "@/features/editor/seeds/seeds.svelte";
  import Splitter from "@/components/ui/Splitter.svelte";
  import { SqlDrawerState } from "@/features/sql/sqlDrawer.svelte";
import { fingerprintSchema } from "@nebuladb/dbml-engine";
import { DeploymentDrawerState } from "@/features/workspace/drawerState.svelte";
  import { carryViewToProject } from "@/utils/viewCarry";
  import { LintState } from "@/features/editor/lint/lint.svelte";
  import { ProjectConnectionsState } from "@/features/editor/projectConnections.svelte";
  import { HistoryPreviewState } from "@/features/editor/history/historyPreview.svelte";
  import { SchemaQuality } from "@/features/editor/lint/schemaQuality.svelte";
  import type { RevisionSummary } from "@/services/projectsApi";
  import HistoryPreviewBanner from "@/features/editor/history/HistoryPreviewBanner.svelte";
  import DriftBanner from "@/features/editor/drift/DriftBanner.svelte";
  import type { TabItem } from "@/components/ui/Tabs.svelte";
  import {
    AlertTriangleIcon,
    ClockIcon,
    CodeIcon,
    NoteIcon,
    LayersIcon,
    SparklesIcon,
  } from "@/components/icons/Icons";
  import type { WorkspaceTab } from "@/features/projects/projectRouting.svelte";
  import { visibleWorkspaceTabs } from "@/features/projects/workspaceTabs";
  import { openProjectSource } from "@/features/palette/openProjectSource";
  import WorkspaceBar from "@/features/workspace/WorkspaceBar.svelte";
  import { provideWorkspace } from "@/features/workspace/workspaceContext";
  import { useProjectDoc } from "@/features/collaboration/projectDoc.svelte";
  import { useAwarenessStates, useRemoteSelections } from "@/features/collaboration/awarenessStates.svelte";
  import CanvasArea from "@/features/editor/canvas/CanvasArea.svelte";
  import Icon from "@/components/icons/Icon.svelte";
  import { ChevronRightIcon } from "@/components/icons/Icons";
  import { DEFAULT_PALETTE } from "@/components/inputs/colorSwatches";
  import {
    loadHighlightLinks,
    loadShowValidationIssues,
    loadWorkspaceTourSeen,
    saveWorkspaceTourSeen,
    saveHighlightLinks,
    saveShowValidationIssues,
  } from "@/utils/preferences";
  import type { CanvasExportHandle, CanvasNavigateHandle, ProjectSummary, Session } from "@/types/index";
  import { CanvasNodesState } from "@/features/editor/hooks/useCanvasNodes/canvasNodes.svelte";
  import { CanvasEdgesState } from "@/features/editor/hooks/canvasEdges.svelte";
  import { useCanvasFontScale } from "@/features/editor/hooks/canvasFontScale.svelte";
  import { activeDetailLevelOf, createProjectMutations } from "@/features/editor/hooks/projectMutations";
  import { useEditorKeyboardShortcuts } from "@/features/editor/hooks/editorKeyboardShortcuts.svelte";
  import { useCanvasClipboard } from "@/features/editor/hooks/canvasClipboard.svelte";
  import { useProgressiveDetail } from "@/features/editor/hooks/progressiveDetail.svelte";
  import { dismissEarlySnapshot } from "@/utils/earlyStart";
  import OpeningProgress from "@/features/editor/OpeningProgress.svelte";
  import { useFlashMessage } from "@/hooks/flashMessage.svelte";
  import { useCanvasCommandRunner } from "@/features/editor/hooks/canvasCommandRunner.svelte";
  import EmptyCanvasGuide from "@/features/editor/EmptyCanvasGuide.svelte";
  import ProjectToolbar from "@/features/editor/ProjectToolbar.svelte";
  import EditorDialogs from "@/features/editor/EditorDialogs.svelte";
  import ProjectTabPanels from "@/features/editor/ProjectTabPanels.svelte";
  import { useTranslation } from "@/i18n/i18n.svelte";
  import { useCanvasCommands } from "@/features/plugins/plugins.svelte";
  import { inboxPush } from "@/features/notifications/inboxPush.svelte";
  import { commentsSession } from "@/features/editor/comments/commentsSession";
  import McdCanvas from "@/features/editor/mcd/McdCanvas.svelte";
  import type { EditorViewMode } from "@/features/editor/mcd/ViewModeToggle.svelte";
  import DbmlPanel from "@/features/editor/dbml/DbmlPanel.svelte";
  import WorkspaceTour from "@/features/onboarding/WorkspaceTour.svelte";
  import { tourStepsFor } from "@/features/onboarding/tourSteps";
  import SettingsModal from "@/features/settings/SettingsModal.svelte";

  let props: {
    project: ProjectSummary;
    session: Session;
    onDisplayNameChange: (name: string) => Promise<void>;
    onLogout: () => void;
    onOpenSettings?: () => void;
    onBack: () => void;
    /** Table (and optionally column) to centre on once the document has loaded — from a cross-project search hit. */
    initialFocus?: { tableName: string; fieldName?: string } | null;
    /** The workspace tab the URL names. Optional: the perf harness mounts the editor with no router. */
    tab?: WorkspaceTab;
    onTabChange?: (tab: WorkspaceTab) => void;
    /** Opens another project by id — where a notification leads. */
    onOpenProject?: (projectId: string) => void;
    /** Opens Admin → Connections; only given to an instance administrator, who is the one who can attach a database. */
    onOpenConnectionsAdmin?: () => void;
  } = $props();

  const { t } = useTranslation();
  const project = $derived(props.project);
  const user = $derived(props.session.displayName);
  // What comment composers need and are far from: the project to ask who can be mentioned, the account to stamp.
  $effect(() => {
    commentsSession.set({ projectId: project.id, userId: props.session.id });
    return () => commentsSession.set(null);
  });
  /**
   * A `view` grant is enforced by the server, which simply drops the Yjs
   * updates it receives from a read-only connection — silently, with no
   * rejection frame. So without a client-side gate the whole editor stayed
   * live: tables dragged, DBML typed, buttons worked, and every change
   * vanished on reload with nothing ever having said no. Everything that can
   * write to the document is gated on this.
   */
  const canWrite = $derived(project.permission !== "view");

  // Table locks: mirrored here so the editor does not offer what the server
  // would refuse. The server remains the one that enforces them.
  const tableLocks = new TableLocksState(() => project.id);
  let lockDialogTableId = $state<string | null>(null);
  const openLockDialog = (tableId: string) => (lockDialogTableId = tableId);
  let showLocksList = $state(false);
  // Tables' initial rows (seeds): mirrored for the canvas icon; the dialog edits them.
  const seeds = new SeedsState(
    () => project.id,
    () => seedSchemaKey,
  );
  let seedDialogTableId = $state<string | null>(null);
  let showSeedOverview = $state(false);
  /** Set when the dialog was opened from the console to take the database's rows. */
  let seedFromDatabase = $state(false);
  const openSeedDialog = (tableId: string) => {
    seedFromDatabase = false;
    seedDialogTableId = tableId;
  };
  // The schema linter's rules for this project; the findings themselves are computed here, on the live document.
  const lint = new LintState(() => project.id);
  const tellLockedTablesKept = (tables: string[]) =>
    toast.warning(t("locks.keptToast", { tables: tables.join(", "), count: tables.length }));
  const databases = new ProjectConnectionsState(
    () => project.id,
    () => props.session.isAdmin,
  );

  function handleServerNotice(notice: ServerNotice) {
    if (notice.type === "drift-changed") void databases.refreshDrift();
    else if (notice.type === "locks-changed") void tableLocks.refresh();
    else if (notice.type === "seeds-changed") void seeds.refresh();
    else if (notice.type === "lint-changed") void lint.refresh();
    else if (notice.type === "notification") inboxPush.signal();
    else if (notice.type === "reviews-changed") reviewsSeen += 1;
    else if (notice.type === "table-locked") {
      toast.warning(t("locks.revertedToast", { tables: notice.tables.join(", "), count: notice.tables.length }));
      // The local picture was evidently out of date — that is how the change got offered at all.
      void tableLocks.refresh();
    }
  }

  const docHandle = useProjectDoc(
    () => project.id,
    () => project.name,
    () => user,
    handleServerNotice,
  );
  const liveProject = $derived(docHandle.project);
  const doc = $derived(docHandle.doc);
  /** Handed to the write paths in place of `doc`: every mutator already early-returns on a null doc, so one substitution closes all of them at once. */
  const writeDoc = $derived(canWrite ? doc : null);
  const remoteAwareness = useAwarenessStates(() => docHandle.awareness);
  const remoteSelections = useRemoteSelections(() => docHandle.awareness);
  let showImport = $state(false);
  let showExport = $state(false);
  let showConvertTypes = $state(false);
  let dbmlOpen = $state(true);
  let showPlugins = $state(false);
  let showSettings = $state(false);
  /** Counts completed deployments — the pipeline refetches on it. */
  let deploymentsSeen = $state(0);
  /** Counts the server's "a review request changed" notices — the deployments tab refetches on it. */
  let reviewsSeen = $state(0);
  let viewMode = $state<EditorViewMode>("mld");
  // ---- Workspace tabs --------------------------------------------------------
  // The schema editor is one section of the project among several. Which ones
  // are offered follows what the server would allow: the database console is
  // for instance administrators and for members granted one of the project's
  // databases, deployments for those who may deploy (`deploy` or `administrator`).
  const isProjectAdmin = $derived(project.permission === "administrator");
  const canDeploy = $derived(isProjectAdmin || project.permission === "deploy");
  const TAB_ICONS = {
    schema: CodeIcon,
    deployments: SparklesIcon,
    history: ClockIcon,
    problems: AlertTriangleIcon,
    dictionary: NoteIcon,
    variants: LayersIcon,
  };
  const workspaceTabs = $derived(
    // Deployments is not a tab of its own: it opens beside the diagram (`deployments` below), the URL segment stays.
    visibleWorkspaceTabs(project.permission)
      .filter((id) => id !== "deployments")
      .map(
      (id): TabItem<WorkspaceTab> => ({
        id,
        label: t(`workspace.tab.${id}`),
        icon: TAB_ICONS[id],
        badge: id === "problems" && quality.findings.length > 0 ? quality.findings.length : undefined,
      }),
    ),
  );
  // A tab named by the URL but not offered to this user (a shared link, a
  // permission that changed) quietly shows the schema instead of an empty page.
  let localTab = $state<WorkspaceTab>("schema");
  const requestedTab = $derived(props.tab ?? localTab);
  const tab = $derived(workspaceTabs.some((item) => item.id === requestedTab) ? requestedTab : "schema");
  /** The tabs that replace the editor; a dictionary or history that has no document yet falls back to the schema. */
  const showsPanel = $derived(
    tab === "problems" ||
      tab === "variants" ||
      (Boolean(liveProject) && (tab === "dictionary" || tab === "history")),
  );
  // The deployment panel beside the diagram — see `DeploymentDrawerState`.
  const deployments = new DeploymentDrawerState({
    allowed: () => canDeploy,
    visible: () => tab === "schema",
  });
  /** Only worked out once the drawer has been opened: fingerprinting a big schema on every edit is not free. */
  const schemaHash = $derived(deployments.mounted && liveProject ? fingerprintSchema(liveProject).hash : undefined);
  const setTab = (next: WorkspaceTab) => {
    if (next === "deployments") {
      // A link to the deployments (drift banner, palette, an old URL) opens the drawer over the schema.
      localTab = "schema";
      props.onTabChange?.("schema");
      if (deployments.usable) deployments.setOpen(true);
      return;
    }
    localTab = next;
    props.onTabChange?.(next);
  };

  // `/project/:id/deployments`, as bookmarked or linked before the drawer existed.
  $effect(() => {
    if (props.tab !== "deployments") return;
    if (deployments.usable) deployments.setOpen(true);
    props.onTabChange?.("schema");
  });

  const history = new HistoryPreviewState(
    () => project.id,
    () => liveProject,
  );
  function previewRevision(revision: RevisionSummary, revisionProject: Project) {
    history.show(revision, revisionProject);
    viewMode = "mld";
    setTab("schema");
  }

  const canvasCommands = useCanvasCommands(() => project.id);
  const fontScale = useCanvasFontScale();
  let highlightLinks = $state(loadHighlightLinks());
  let showValidationIssues = $state(loadShowValidationIssues());
  let hoveredFieldId = $state<string | null>(null);
  let hoveredTableId = $state<string | null>(null);
  let selectedFieldId = $state<string | null>(null);
  let selectedEdgeId = $state<string | null>(null);
  let dbmlScrollRequest = $state.raw<{ tableName: string; requestId: number } | null>(null);

  // Stable identities: the per-table node cache keys on the callback bundle,
  // so these must never be re-created.
  const goToDbml = (tableName: string) => {
    dbmlOpen = true;
    dbmlScrollRequest = { tableName, requestId: (dbmlScrollRequest?.requestId ?? 0) + 1 };
  };
  // While the viewport pans or zooms, tables slide under a pointer that
  // isn't moving and the browser reports each one as a hover: every frame of
  // the gesture then re-highlighted relations and handed the flow a new edge
  // array. Hover is dropped when the gesture starts and ignored until it ends.
  let viewportMoving = false;
  const setViewportMoving = (moving: boolean) => {
    viewportMoving = moving;
    if (moving) {
      hoveredFieldId = null;
      hoveredTableId = null;
    }
  };
  const setHoveredFieldId = (id: string | null) => {
    if (!viewportMoving) hoveredFieldId = id;
  };
  const setHoveredTableId = (id: string | null) => {
    if (!viewportMoving) hoveredTableId = id;
  };
  const setSelectedFieldId = (id: string | null) => (selectedFieldId = id);
  const setSelectedEdgeId = (id: string | null) => (selectedEdgeId = id);
  const openPlugins = () => (showPlugins = true);
  const clearFieldSelection = () => {
    selectedFieldId = null;
    selectedEdgeId = null;
  };

  function handleHighlightLinksChange(value: boolean) {
    highlightLinks = value;
    saveHighlightLinks(value);
  }

  function handleShowValidationIssuesChange(value: boolean) {
    showValidationIssues = value;
    saveShowValidationIssues(value);
  }

  // Findings, canvas issues, frozen tables, safe fixes and dictionary notes — see `SchemaQuality`.
  // The columns of the tables that have a seed: what its values are checked against (see `SeedsState`).
  const seedSchemaKey: string = $derived(
    (liveProject?.tables ?? [])
      .filter((table) => seeds.byTable.has(table.id))
      .map((table) => `${table.id}:${table.fields.map((field) => `${field.id}=${field.name}:${field.type}`).join(",")}`)
      .join("|"),
  );
  const quality = new SchemaQuality({
    seeds: () => seeds.byTable,
    project: () => liveProject,
    writeDoc: () => writeDoc,
    canWrite: () => canWrite,
    settings: () => lint.settings,
    frozenTableIds: () => tableLocks.view.frozen,
  });

  // Populated by CanvasArea so ExportDialog (outside the canvas) can still
  // trigger a canvas screenshot.
  const canvasExportRef: { current: CanvasExportHandle | null } = { current: null };
  const captureCanvasImage = (format: "png" | "svg") =>
    canvasExportRef.current?.capture(format) ?? Promise.reject(new Error(t("editor.canvasNotReady")));

  // Same shape as the export handle above — this one drives the DBML editor's
  // double-click-to-canvas navigation instead of a screenshot.
  const canvasNavigateRef: { current: CanvasNavigateHandle | null } = { current: null };
  /** Returns whether the canvas actually found the table — false while it hasn't rendered its nodes yet. */
  function onNavigateToCanvas(target: { tableName: string; fieldName?: string }): boolean {
    const table = liveProject?.tables.find((tbl) => tbl.name.toLowerCase() === target.tableName.toLowerCase());
    if (!table) return false;
    const found = canvasNavigateRef.current?.goToTable(table.id) ?? false;
    const field = target.fieldName
      ? table.fields.find((f) => f.name.toLowerCase() === target.fieldName!.toLowerCase())
      : undefined;
    selectedFieldId = field?.id ?? null;
    return found;
  }

  // The SQL drawer under the schema — see `SqlDrawerState`.
  const sql = new SqlDrawerState({
    connection: () => databases.activeConnection,
    allowed: () => databases.mayQuery(databases.activeConnection?.id),
    visible: () => tab === "schema",
  });
  const canUseSql = $derived(sql.usable);
  // A deployment made meanwhile (Deployments tab) is known again when the schema comes back.
  $effect(() => {
    if (tab === "schema") void databases.refresh();
  });

  // What the canvas should centre on as soon as it can: the table a search hit
  // or a link asked for when the project opened, or one requested later from
  // another tab (the console sending a structural change to the schema).
  /**
   * The canvas is mounted one task after the first paint. Building its tables is the longest single piece
   * of work in opening a project; done first, it holds back the code that is ready long before it.
   */
  let canvasReady = $state(false);
  onMount(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reveal = () => (canvasReady = true);
    const frame = requestAnimationFrame(() => (timer = setTimeout(reveal, 0)));
    // A hidden tab pauses animation frames; the canvas must still come.
    const safety = setTimeout(reveal, 250);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      clearTimeout(safety);
    };
  });

  // The guided tour: offered once per browser, on the first project opened, then from the help button. The perf
  // harness mounts the editor with no router (`onTabChange` absent) and is never interrupted by it.
  let tourOpen = $state(false);
  const tourSteps = $derived(
    tourStepsFor({
      tabs: workspaceTabs.map((item) => item.id),
      deployments: deployments.usable,
      sql: canUseSql,
    }),
  );
  $effect(() => {
    if (!canvasReady || !liveProject || !props.onTabChange || loadWorkspaceTourSeen()) return;
    // Marked as seen when it starts, not when it ends: a reload halfway must not bring it back.
    saveWorkspaceTourSeen();
    tourOpen = true;
  });

  let focusRequest = $state.raw<{ tableName: string; fieldName?: string } | null>(untrack(() => props.initialFocus) ?? null);
  provideWorkspace({
    openInSchema: (projectId, tableName, fieldName) => {
      if (projectId !== project.id) return false;
      setTab("schema");
      if (tableName) focusRequest = { tableName, fieldName };
      return true;
    },
    seedFromDatabase: (tableName) => {
      const table = liveProject?.tables.find((tbl) => tbl.name.toLowerCase() === tableName.toLowerCase());
      if (!table || !seedEditable(table.id)) return false;
      setTab("schema");
      focusRequest = { tableName: table.name };
      seedFromDatabase = true;
      seedDialogTableId = table.id;
      return true;
    },
  });

  // The global palette (Ctrl+K) searches this project's tables itself and jumps here to show one.
  $effect(() => {
    openProjectSource.set({
      projectId: project.id,
      tables: () => liveProject?.tables ?? [],
      openTable: (tableName, fieldName) => {
        setTab("schema");
        focusRequest = { tableName, fieldName };
      },
    });
    return () => openProjectSource.set(null);
  });

  // One-shot: centre on the requested table once it exists in the doc *and*
  // the canvas can navigate. Both arrive later than mount, independently:
  // `liveProject` is non-null (but empty) before the first sync lands, and the
  // canvas only reports ready after Svelte Flow's own initial fit. So this
  // re-arms on every doc change until the target shows up, retries per frame
  // until the canvas accepts the jump, and only then marks itself done.
  $effect(() => {
    const focus = focusRequest;
    const tables = liveProject?.tables;
    if (!focus || !tables || tab !== "schema") return;
    if (!tables.some((table) => table.name.toLowerCase() === focus.tableName.toLowerCase())) return;
    let attempts = 0;
    let frame = 0;
    const tryFocus = () => {
      if (canvasNavigateRef.current && onNavigateToCanvas(focus)) {
        focusRequest = null;
        return;
      }
      if (++attempts < 120) frame = requestAnimationFrame(tryFocus);
    };
    frame = requestAnimationFrame(tryFocus);
    return () => cancelAnimationFrame(frame);
  });

  // Fields that are some ref's endpoint for a given table — shown outside
  // compact detail level even if not PK. A fresh Map/Set per project change;
  // the node cache compares the per-table Sets by content, not reference.
  const refFieldIdsByTable = $derived.by(() => {
    const map = new Map<string, Set<string>>();
    if (!liveProject) return map;
    for (const table of liveProject.tables) map.set(table.id, new Set());
    for (const ref of liveProject.refs) {
      map.get(ref.from.tableId)?.add(ref.from.fieldId);
      map.get(ref.to.tableId)?.add(ref.to.fieldId);
    }
    return map;
  });

  const palette = $derived(liveProject?.paletteColors ?? DEFAULT_PALETTE);
  const onPaletteChange = (next: string[]) => {
    if (doc) getMetaMap(doc).set("paletteColors", next);
  };

  // Keyed by the real (Yjs-backed) table object, which `readProjectFromDoc`
  // already keeps reference-stable per id across doc updates that don't touch
  // that particular table. Without this cache, minting a compact copy fresh on
  // every recompute handed every *unchanged* table a new identity too —
  // defeating the per-table node cache's whole point.
  const compactOverrideCache = new WeakMap<Table, Table>();
  let detailRequested = $derived(readDetailChoice(project.id));
  const compactForced = $derived(
    !detailRequested && (liveProject?.tables.length ?? 0) > RENDER_LOD_TABLE_THRESHOLD,
  );
  const renderProject = $derived.by((): Project | null => {
    if (!liveProject || !compactForced) return liveProject;
    return {
      ...liveProject,
      tables: liveProject.tables.map((tbl) => {
        if (tbl.detailLevel === "compact") return tbl;
        let overridden = compactOverrideCache.get(tbl);
        if (!overridden) {
          overridden = { ...tbl, detailLevel: "compact" as const };
          compactOverrideCache.set(tbl, overridden);
        }
        return overridden;
      }),
    };
  });

  const nodesState = new CanvasNodesState({
    liveProject: () => renderProject,
    doc: () => doc,
    refFieldIdsByTable: () => refFieldIdsByTable,
    user: () => user,
    onGoToDbml: goToDbml,
    onFieldHoverChange: setHoveredFieldId,
    onTableHoverChange: setHoveredTableId,
    selectedFieldId: () => selectedFieldId,
    onSelectField: setSelectedFieldId,
    canWrite: () => canWrite,
    issuesByTable: () => quality.issuesByTable,
    showValidationIssues: () => showValidationIssues,
    locks: () => tableLocks.view,
    onManageLock: openLockDialog,
    seeds: () => seeds.byTable,
    onManageSeed: openSeedDialog,
    onLockedTablesKept: tellLockedTablesKept,
    viewData: () => (canUseSql && databases.deployed ? sql.viewTableData : null),
    historyDiff: () => (tab === "schema" ? history.diffStatus : null),
  });
  /** A `full` lock freezes the rows as well as the shape, for whoever it binds. */
  const seedEditable = (tableId: string) =>
    canWrite &&
    !(tableLocks.view.byTable.get(tableId)?.level === "full" && tableLocks.view.frozen.has(tableId));

  // Same array back while the selected set is unchanged — a drag frame
  // replaces `nodes` without changing which tables are selected, and nothing
  // keyed on the selection should hear about it.
  let lastSelectedTableIds: string[] = [];
  const selectedTableIds = $derived.by(() => {
    const next = nodesState.nodes.filter((n) => n.type === "table" && n.selected).map((n) => n.id);
    if (sameIds(next, lastSelectedTableIds)) return lastSelectedTableIds;
    lastSelectedTableIds = next;
    return next;
  });

  const commandRunner = useCanvasCommandRunner({
    liveProject: () => liveProject,
    doc: () => doc,
    canWrite: () => canWrite,
    canvasCommands: () => canvasCommands.list,
    selectedTableIds: () => untrack(() => selectedTableIds),
  });

  // A big schema opens with its tables lite and gives them their columns back in the background.
  const detail = useProgressiveDetail(() => liveProject?.tables ?? []);

  const edgesState = new CanvasEdgesState({
    liveProject: () => renderProject,
    doc: () => doc,
    nodes: () => nodesState.nodes,
    highlightLinks: () => highlightLinks,
    hoveredFieldId: () => hoveredFieldId,
    hoveredTableId: () => hoveredTableId,
    selectedFieldId: () => selectedFieldId,
    selectedEdgeId: () => selectedEdgeId,
    onSelectEdge: setSelectedEdgeId,
    palette: () => palette,
    onPaletteChange,
    canWrite: () => canWrite,
    dragging: () => nodesState.dragging,
    issuesByRef: () => quality.issuesByRef,
    frozenTableIds: () => tableLocks.view.frozen,
    lite: () => detail.edgeLite,
    showValidationIssues: () => showValidationIssues,
    selectedTableIds: () => selectedTableIds,
  });

  const mutations = createProjectMutations(
    () => liveProject,
    () => writeDoc,
    () => nodesState.nodes,
    {
      frozenTableIds: () => tableLocks.view.frozen,
      onLockedRelation: (table) => toast.warning(t("locks.relationLocked", { table })),
    },
  );
  // What is drawn, not what is stored: a big schema shows "compact" until asked otherwise.
  const activeDetailLevel = $derived(compactForced ? "compact" : activeDetailLevelOf(liveProject));

  // Inert while viewing the MCD: nothing dragged there is ever written to the
  // project, so routing Ctrl+Z through the real Yjs history would either no-op
  // confusingly or undo an unrelated MLD edit. `McdCanvas` owns its own local
  // undo/redo for node dragging instead.
  useEditorKeyboardShortcuts(
    () => docHandle.undoManager,
    mutations.duplicateSelected,
    // The canvas is not mounted on the other tabs: Ctrl+Z there must not undo an edit nobody is looking at.
    () => canWrite && viewMode === "mld" && tab === "schema",
  );

  // Copy / paste of tables through the system clipboard — see `tableClipboard.ts`.
  const clipboardStatus = useFlashMessage(3000);
  const COPYABLE_NODE_TYPES = new Set(["table", "enum", "zone", "sticky"]);
  const selectedNodeIds = (type: string) =>
    nodesState.nodes.filter((n) => n.type === type && n.selected).map((n) => n.id);
  const selectedCopyCount = $derived(
    nodesState.nodes.filter((n) => n.selected && COPYABLE_NODE_TYPES.has(n.type ?? "")).length,
  );
  const clipboard = useCanvasClipboard({
    project: () => liveProject,
    selection: () => ({
      tableIds: selectedNodeIds("table"),
      enumIds: selectedNodeIds("enum"),
      zoneIds: selectedNodeIds("zone"),
      noteIds: selectedNodeIds("sticky"),
    }),
    canCopy: () => viewMode === "mld" && tab === "schema",
    canPaste: () => canWrite && viewMode === "mld" && tab === "schema",
    paste: mutations.pasteElements,
    onCopied: (count) => clipboardStatus.flash(t("canvas.elementsCopied", { count })),
    onPasted: (count) => clipboardStatus.flash(t("canvas.elementsPasted", { count })),
    onNothingToPaste: () => clipboardStatus.flash(t("canvas.nothingToPaste")),
  });
</script>

<div style="width: 100%; height: 100%; display: flex; flex-direction: column">
  <ProjectToolbar
    projectName={project.name}
    viewOnly={!canWrite}
    onBack={props.onBack}
    onUndo={() => docHandle.undoManager?.undo()}
    onRedo={() => docHandle.undoManager?.redo()}
    onShowImport={() => (showImport = true)}
    onShowExport={() => (showExport = true)}
    onOpenSettings={props.onOpenSettings ?? (() => (showSettings = true))}
    onStartTour={() => (tourOpen = true)}
    follow={props.onOpenProject
      ? {
          projectId: project.id,
          onOpenProject: props.onOpenProject,
          onSwitchVariant: (targetId: string) => {
            carryViewToProject(project.id, targetId, props.session.id);
            props.onOpenProject?.(targetId);
          },
        }
      : undefined}
    localUser={user}
    remoteAwareness={remoteAwareness.states}
  />
  {#if showSettings}
    <SettingsModal
      session={props.session}
      projectId={project.id}
      onClose={() => (showSettings = false)}
      onDisplayNameChange={props.onDisplayNameChange}
      onLogout={props.onLogout}
    />
  {/if}

  <WorkspaceBar
    tabs={workspaceTabs}
    {tab}
    onTabChange={setTab}
    connections={databases.connections}
    connectionId={databases.connectionId}
    onConnectionChange={(id) => (databases.connectionId = id)}
    sqlOpen={sql.open}
    onToggleSql={canUseSql && tab === "schema" ? () => sql.setOpen(!sql.open) : undefined}
    deploymentsOpen={deployments.open}
    onToggleDeployments={deployments.usable && tab === "schema" ? () => deployments.setOpen(!deployments.open) : undefined}
    lockCount={tableLocks.view.byTable.size}
    onShowLocks={() => (showLocksList = true)}
    seedSummary={liveProject && liveProject.tables.length > 0
      ? {
          tables: liveProject.tables.length,
          seeded: liveProject.tables.filter((table) => seeds.byTable.has(table.id)).length,
        }
      : null}
    onShowSeeds={() => (showSeedOverview = true)}
  />
  {#each databases.drift as entry (entry.connectionId)}
    <DriftBanner
      projectId={project.id}
      {entry}
      canInspect={canDeploy}
      canManage={isProjectAdmin}
      onShowDifferences={(id) => {
        databases.connectionId = id;
        setTab("deployments");
      }}
    />
  {/each}

  <!-- The other tabs replace the editor rather than cover it: an unmounted
       canvas has no keyboard shortcuts, clipboard handlers or selection to act
       on by accident. The document connection lives above, so nothing is lost. -->
  <!-- Row: the editor or a tab panel, and — kept mounted once opened — the deployment drawer, which stays alive
       across tab switches so the analysis it holds is not lost when someone goes to fix the schema or the problems. -->
  <div class="flex min-h-0 min-w-0 flex-1 flex-row">
  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
  {#if showsPanel}
    <ProjectTabPanels
      {tab}
      {project}
      {liveProject}
      {user}
      {quality}
      {lint}
      {history}
      {canWrite}
      {isProjectAdmin}
      onOpenProject={props.onOpenProject}
      {setTab}
      onOpenTable={(tableName, fieldName) => {
        setTab("schema");
        focusRequest = { tableName, fieldName };
      }}
      onPreviewRevision={previewRevision}
    />
  {:else}
  {#if history.preview && history.diff}
    <HistoryPreviewBanner
      projectId={project.id}
      revision={history.preview.revision}
      diff={history.diff}
      canRestore={canWrite}
      onBack={() => setTab("history")}
      onClose={history.close}
    />
  {/if}
  <div class="flex min-h-0 min-w-0 flex-1 flex-row">
  <div class="relative flex min-h-0 min-w-0 flex-1">
    {#if dbmlOpen && liveProject}
      <DbmlPanel
        project={liveProject}
        projectId={project.id}
        readOnly={!canWrite}
        onClose={() => (dbmlOpen = false)}
        onConvertTypes={canWrite ? () => (showConvertTypes = true) : undefined}
        scrollToTable={dbmlScrollRequest}
        {onNavigateToCanvas}
        findings={quality.dbmlFindings}
        frozenTables={quality.frozenTableNames}
        onLockedEdit={quality.tellLockedEdit}
      />
    {:else}
      <button
        class="absolute left-2 top-2 z-[5] flex h-[26px] w-[26px] cursor-pointer items-center justify-center rounded-sm border border-border bg-surface-raised p-0 text-text-muted shadow-sm hover:bg-surface-hover hover:text-text"
        onclick={() => (dbmlOpen = true)}
        data-tooltip={t("editor.showDbmlEditor")}
        data-tooltip-pos="bottom"
        aria-label={t("editor.showDbmlEditor")}
      >
        <Icon icon={ChevronRightIcon} size={15} />
      </button>
    {/if}
    {#if canWrite && viewMode === "mld" && liveProject && liveProject.tables.length === 0 && !history.preview}
      <EmptyCanvasGuide projectId={project.id} onAddTable={() => mutations.addTable()} onImport={() => (showImport = true)} />
    {/if}
    <OpeningProgress working={detail.active && !detail.settled} progress={detail.progress} />
    {#if canvasReady}
    <SvelteFlowProvider>
      <!-- Keyed on the view mode: a fresh mount each switch (never a diff),
           which also replays this entrance animation every time — a quick
           fade+scale so the switch reads as a mode change instead of a jump cut. -->
      {#key viewMode}
        <div class="flex min-h-0 min-w-0 flex-1 animate-view-switch-in">
          {#if viewMode === "mld"}
            <CanvasArea
              {nodesState}
              edges={edgesState.edges}
              {selectedTableIds}
              {selectedCopyCount}
              remoteSelections={remoteSelections.selections}
              onDeleteEdges={mutations.deleteEdges}
              onConnect={mutations.onConnect}
              awareness={docHandle.awareness}
              onAddTable={mutations.addTable}
              onAddZone={mutations.addZone}
              onAddNote={mutations.addStickyNote}
              onAddEnum={mutations.addEnum}
              onGroupTables={commandRunner.onGroupTables}
              onSetTablesColor={mutations.setTablesColor}
              {palette}
              fontScale={fontScale.fontScale}
              {activeDetailLevel}
              onSetDetailLevel={(level) => {
                detailRequested = level !== "compact";
                writeDetailChoice(project.id, detailRequested);
                mutations.setAllDetailLevels(level);
              }}
              {highlightLinks}
              onHighlightLinksChange={handleHighlightLinksChange}
              {showValidationIssues}
              onShowValidationIssuesChange={handleShowValidationIssuesChange}
              projectId={project.id}
              viewportUserId={props.session.id}
              exportRef={canvasExportRef}
              navigateRef={canvasNavigateRef}
              canvasCommands={canvasCommands.list}
              onRunCanvasCommand={commandRunner.runCanvasCommand}
              onOpenPlugins={openPlugins}
              statusMessage={clipboardStatus.message ?? commandRunner.pluginMessage}
              onCopyTables={clipboard.copy}
              onPasteTables={clipboard.pasteAt}
              {selectedEdgeId}
              onSelectEdge={setSelectedEdgeId}
              onClearFieldSelection={clearFieldSelection}
              {canWrite}
              {viewMode}
              onSetViewMode={(mode) => (viewMode = mode)}
              onViewportMovingChange={setViewportMoving}
              enums={liveProject?.enums ?? []}
              lite={detail.lite}
              liteActive={detail.active}
              liteSettled={detail.settled}
              onUpgradeLite={detail.upgrade}
              onUpgradeAllLite={detail.upgradeAll}
              onFirstFit={() => {
                detail.start();
                // Two frames on, the canvas is painted: the picture that stood in for it can go.
                requestAnimationFrame(() => requestAnimationFrame(dismissEarlySnapshot));
              }}
            />
          {:else if liveProject}
            <McdCanvas
              project={liveProject}
              projectId={project.id}
              viewportUserId={props.session.id}
              {viewMode}
              onSetViewMode={(mode) => (viewMode = mode)}
              locks={tableLocks.view.byTable}
            />
          {/if}
        </div>
      {/key}
    </SvelteFlowProvider>
    {:else}
      <div class="flex min-h-0 min-w-0 flex-1 bg-[var(--color-bg-canvas)]"></div>
    {/if}
  </div>
  {#if sql.open && canUseSql && databases.activeConnection}
    <Splitter
      bind:size={sql.width}
      min={SqlDrawerState.MIN_WIDTH}
      max={SqlDrawerState.MAX_WIDTH}
      edge="left"
      aria-label={t("workspace.sql.resize")}
      onCommit={sql.rememberWidth}
    />
    <div class="flex min-h-0 max-w-[85%] shrink-0 flex-col border-l border-border" style:width="{sql.width}px">
      {#await import("@/features/sql/EditorSqlDrawer.svelte") then { default: EditorSqlDrawer }}
        <!-- Keyed: the drawer and its history belong to one connection. -->
        {#key databases.activeConnection.id}
          <EditorSqlDrawer
            connection={databases.activeConnection}
            schemaTables={liveProject?.tables ?? []}
            request={sql.request}
            onClose={() => sql.setOpen(false)}
          />
        {/key}
      {/await}
    </div>
  {/if}
  </div>
  {/if}
  </div>
  {#if deployments.mounted}
    <!-- Kept mounted once opened, only hidden when closed: the analysis it holds can take long to redo. -->
    <div style:display={deployments.showing ? "contents" : "none"}>
      <Splitter
        bind:size={deployments.width}
        min={DeploymentDrawerState.MIN_WIDTH}
        max={DeploymentDrawerState.MAX_WIDTH}
        edge="left"
        aria-label={t("workspace.deployments.resize")}
        onCommit={deployments.rememberWidth}
      />
      <div class="flex min-h-0 max-w-[85%] shrink-0 flex-col border-l border-border" style:width="{deployments.width}px">
        {#await import("@/features/workspace/DeploymentDrawer.svelte") then { default: DeploymentDrawer }}
          <DeploymentDrawer
            projectId={project.id}
            connection={databases.activeConnection}
            connections={databases.connections}
            refreshKey={deploymentsSeen}
            reviewsKey={reviewsSeen}
            {schemaHash}
            onDeployTo={(id) => (databases.connectionId = id)}
            {canDeploy}
            canManage={isProjectAdmin}
            tableNames={liveProject?.tables.map((table) => table.name) ?? []}
            canSkipStage={props.session.isAdmin}
            onOpenConnectionsAdmin={props.onOpenConnectionsAdmin}
            onDeployed={() => (deploymentsSeen += 1)}
            onShowProblems={() => setTab("problems")}
            onShowInGraph={(tableName, fieldName) => (focusRequest = { tableName, fieldName })}
            onShowInCode={goToDbml}
            canClean={isProjectAdmin}
            tableExists={(name) => liveProject?.tables.some((table) => table.name.toLowerCase() === name.toLowerCase()) ?? false}
            onClose={() => deployments.setOpen(false)}
          />
        {/await}
      </div>
    </div>
  {/if}
  </div>

  <EditorDialogs
    {project}
    {liveProject}
    session={props.session}
    {canWrite}
    bind:showImport
    bind:showExport
    bind:showConvertTypes
    bind:showPlugins
    bind:showLocksList
    bind:lockDialogTableId
    bind:seedDialogTableId
    bind:showSeedOverview
    onManageSeed={openSeedDialog}
    {seedFromDatabase}
    {tableLocks}
    {seeds}
    {databases}
    {captureCanvasImage}
    onConvertFieldTypes={mutations.convertFieldTypes}
    onOpenTable={(tableName) => {
      setTab("schema");
      focusRequest = { tableName };
    }}
  />
  {#if tourOpen}
    <WorkspaceTour
      steps={tourSteps}
      onClose={() => (tourOpen = false)}
    />
  {/if}
  <!-- Diagnostics overlay for editor stutter/freezes — hidden until Ctrl+Shift+P, see PerfHud. -->
  {#await import("@/components/dev/PerfHud.svelte") then { default: PerfHud }}
    <PerfHud />
  {/await}
</div>
