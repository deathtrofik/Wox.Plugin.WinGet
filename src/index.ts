"use strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";
import type { PublicAPI } from "@wox-launcher/wox-plugin";

type PackageMode = "search" | "list" | "upgrade";
interface WinGetPackage {
  name: string;
  id: string;
  version: string;
  available: string;
  source: string;
}
interface WidgetData { installed: number; updates: number; checkedAt: number }
interface ImportWindowState {
  validatedText: string | null;
  fieldError: string;
  status: string;
  statusError: boolean;
  busy: boolean;
  closed: boolean;
}
const icon = { ImageType: "relative", ImageData: "images/app.png" } as const;
const cache = new Map();
const TTL = 30000;
let api: PublicAPI;
let operationInProgress = false;
let widgetData: WidgetData | null = null;
let widgetCachePath: string | null = null;
let widgetPending = null;
let upgradePending = null;
let upgradeGeneration = 0;
const updateArrow = { ImageType: "svg", ImageData: "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><path d='M12 20V4m-6 6 6-6 6 6' fill='none' stroke='#29d87a' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'/></svg>" } as const;

function run(args: string[], timeout = 30000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("winget.exe", args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) { reject(Object.assign(err, { details: (stderr || stdout || err.message).trim() })); }
      else resolve(stdout);
    });
  });
}

// The header gives column offsets even when a value fills its entire column.
// Its labels are localized, but the columns are always in the same order.
function parseTable(output: string, mode: PackageMode): WinGetPackage[] {
  // WinGet can emit ANSI control sequences; remove them before reading columns.
  // eslint-disable-next-line no-control-regex
  const lines = output.replace(new RegExp("\\x1b\\[[0-?]*[ -/]*[@-~]", "g"), "").split(/\r?\n/);
  const start = lines.findIndex(line => /^\s*-{5,}\s*$/.test(line));
  if (start < 1) return [];
  const header = lines[start - 1];
  const offsets = [...header.matchAll(/\S(?:.*?\S)?(?=\s{2,}|$)/g)].map(m => m.index);
  if (offsets.length < 3) throw new Error("Unrecognized WinGet table header");
  const packages = [];
  for (const line of lines.slice(start + 1)) {
    const cells = offsets.map((offset, i) => line.slice(offset, offsets[i + 1]).trim());
    const [name, id, version] = cells;
    if (!name || !id || !version || id.includes("…") || id.includes("...")) continue;
    if (mode !== "list" && !/^[\w][\w.+{}-]*$/.test(id)) continue;
    const available = mode === "upgrade" || (mode === "list" && offsets.length >= 5) ? cells[3] : "";
    packages.push({ name, id, version, available, source: mode === "search" ? "winget" : cells[cells.length - 1] });
  }
  return packages;
}
function info(title, subtitle) { return { Title: title, SubTitle: subtitle, Icon: icon }; }
function wingetUnavailable(error) {
  return ["ENOENT", "EACCES", "EPERM"].includes(error && error.code);
}
function openOfficialPage(url) {
  return new Promise<void>((resolve, reject) => {
    execFile("rundll32.exe", ["url.dll,FileProtocolHandler", url], { windowsHide: true, timeout: 10000 }, error => error ? reject(error) : resolve());
  });
}
function wingetErrorResult(error) {
  if (!wingetUnavailable(error)) return info("i18n:winget_failed", (error.details || error.message || "").slice(0, 300));
  return {
    Title: "i18n:winget_unavailable",
    SubTitle: "i18n:winget_unavailable_description",
    Icon: icon,
    Actions: [
      { Name: "i18n:open_app_installer", IsDefault: true, Action: async () => openOfficialPage("https://apps.microsoft.com/detail/9nblggh4nns1") },
      { Name: "i18n:open_winget_help", Action: async () => openOfficialPage("https://learn.microsoft.com/windows/package-manager/winget/") }
    ]
  };
}
async function translate(ctx, key, values = {}) {
  const template = await api.GetTranslation(ctx, key);
  return template.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? `{${name}}`);
}
function menuItem(title, subtitle, destination, score) {
  return {
    Title: title,
    SubTitle: subtitle,
    Icon: icon,
    Score: score,
    Id: undefined as string | undefined,
    Actions: [{
      Name: "i18n:open_action",
      IsDefault: true,
      PreventHideAfterAction: true,
      Action: async ctx => api.ChangeQuery(ctx, { QueryType: "input", QueryText: destination })
    }]
  };
}
function menu() {
  const rows = [
    menuItem("i18n:menu_search", "i18n:menu_search_description", "winget search ", 100),
    menuItem("i18n:menu_installed", "i18n:menu_installed_description", "winget installed ", 90),
    menuItem("i18n:menu_updates", "i18n:menu_updates_description", "winget updates ", 80),
    menuItem("i18n:menu_upgrade_all", "i18n:menu_upgrade_all_description", "winget upgrade-all ", 70),
    menuItem("i18n:menu_export", "i18n:menu_export_description", "winget export ", 60),
    menuItem("i18n:menu_import", "i18n:menu_import_description", "winget import ", 50)
  ];
  for (const row of rows) {
    if (["i18n:menu_installed", "i18n:menu_updates"].includes(row.Title)) row.Id = randomUUID();
  }
  return rows;
}
function updateCountTails(count): import('@wox-launcher/wox-plugin').ResultTail[] {
  return [
    { Type: "image", Image: updateArrow, Tooltip: "i18n:label_available" },
    { Type: "text", Text: String(count) }
  ];
}
function cachedUpgradeEntry() {
  const entry = cache.get("upgrade:");
  return entry && Date.now() - entry.time < TTL ? entry : null;
}
function getUpgradeEntry() {
  const cached = cachedUpgradeEntry();
  if (cached) return Promise.resolve(cached);
  if (upgradePending) return upgradePending;
  const generation = upgradeGeneration;
  const promise = run(["upgrade", "--disable-interactivity", "--accept-source-agreements"])
    .then(output => {
      const entry = { time: Date.now(), packages: parseTable(output, "upgrade"), generation };
      if (generation === upgradeGeneration) cache.set("upgrade:", entry);
      return entry;
    })
    .finally(() => { if (upgradePending === promise) upgradePending = null; });
  upgradePending = promise;
  return promise;
}
function invalidatePackageCache() {
  upgradeGeneration++;
  upgradePending = null;
  cache.clear();
}
function populateMenuUpdateCount(ctx, rows, loader = getUpgradeEntry) {
  const targets = rows.filter(row => ["i18n:menu_installed", "i18n:menu_updates"].includes(row.Title));
  if (!targets.length) return;
  const cached = cachedUpgradeEntry();
  if (cached) {
    for (const row of targets) row.Tails = updateCountTails(cached.packages.length);
    return;
  }
  if (!api || typeof api.UpdateResult !== "function") return;
  // Return the menu immediately; Wox can then attach the count to its visible rows.
  setTimeout(() => {
    loader().then(entry => {
      if (entry.generation !== upgradeGeneration) return;
      const tails = updateCountTails(entry.packages.length);
      return Promise.all(targets.map(row => api.UpdateResult(ctx, { Id: row.Id, Tails: tails })));
    }).catch(() => { /* An unavailable WinGet should not block the menu or show a false zero. */ });
  }, 100);
}
function commandSuggestions(input) {
  const entries = menu();
  const keywords = ["search install find поиск установка", "installed list install установленные список", "updates upgrade обновления", "upgrade-all update all обновить все", "export экспорт", "import импорт"];
  const term = input.toLowerCase();
  const matches = entries.filter((_, index) => keywords[index].split(/\s+/).some(word => word.startsWith(term)));
  return matches.length ? matches : entries;
}
function markdownCell(value) {
  return String(value || "—").replace(/\\/g, "\\\\").replace(/([|[\]()*_`#!])/g, "\\$1").replace(/[\r\n]+/g, " ").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function previewFor(pkg, labels, details = ""): import('@wox-launcher/wox-plugin').WoxPreview {
  const rows = [[labels.name, pkg.name], [labels.id, pkg.id], [labels.version, pkg.version], [labels.available, pkg.available], [labels.source, pkg.source]].filter(([, value]) => value);
  if (details) {
    for (const line of details.split(/\r?\n/)) {
      const match = /^\s*([^:]{1,60}):\s+(.+)$/.exec(line);
      if (match) rows.push([match[1].trim(), match[2].trim()]);
    }
  }
  const table = rows.map(([key, value]) => `| ${markdownCell(key)} | ${markdownCell(value)} |`).join("\n");
  return { PreviewType: "markdown", PreviewData: `| ${markdownCell(labels.property)} | ${markdownCell(labels.value)} |\n| :--- | ---: |\n${table}` };
}
async function operation(ctx, args, label) {
  if (operationInProgress) { await api.Notify(ctx, await translate(ctx, "operation_busy")); return; }
  operationInProgress = true;
  try {
    await api.Notify(ctx, await translate(ctx, "operation_started", { name: label }));
    await run(args, 0);
    invalidatePackageCache();
    await invalidateWidget();
    await api.Notify(ctx, await translate(ctx, "operation_completed", { name: label }));
  } catch (e) {
    await api.Notify(ctx, await translate(ctx, "operation_failed", { name: label, error: (e.details || e.message).slice(0, 250) }));
  } finally { operationInProgress = false; }
}
async function invalidateWidget() {
  widgetData = null;
  if (widgetCachePath) await fs.unlink(widgetCachePath).catch(() => {});
}
function validWidgetData(value) {
  return value && Number.isSafeInteger(value.installed) && value.installed >= 0 && Number.isSafeInteger(value.updates) && value.updates >= 0 && Number.isFinite(value.checkedAt) && value.checkedAt > 0 && value.checkedAt <= Date.now();
}
async function widgetInterval(ctx) {
  const allowed = [15, 30, 60, 180, 360, 1440];
  const raw = await api.GetSetting(ctx, "widget_refresh_minutes");
  const value = Number(raw);
  return (allowed.includes(value) ? value : 60) * 60000;
}
async function refreshWidget(ctx, force = false) {
  const interval = await widgetInterval(ctx);
  if (!force && validWidgetData(widgetData) && Date.now() - widgetData.checkedAt < interval) return widgetData;
  if (widgetPending) return widgetPending;
  widgetPending = (async () => {
    const installedOutput = await run(["list", "--disable-interactivity", "--accept-source-agreements"]);
    const updatesOutput = await run(["upgrade", "--disable-interactivity", "--accept-source-agreements"]);
    const value = { installed: parseTable(installedOutput, "list").length, updates: parseTable(updatesOutput, "upgrade").length, checkedAt: Date.now() };
    widgetData = value;
    if (widgetCachePath) {
      try { await fs.writeFile(widgetCachePath, JSON.stringify(value), "utf8"); } catch { /* The widget still works without persistent cache. */ }
    }
    return value;
  })();
  try { return await widgetPending; } finally { widgetPending = null; }
}
function widgetSnapshot(instanceId, data, checked, error) {
  const actions = [
    { Id: "installed", Title: "i18n:menu_installed", ToolbarTitle: "i18n:menu_installed" },
    { Id: "updates", Title: "i18n:menu_updates", ToolbarTitle: "i18n:menu_updates" },
    { Id: "refresh", Title: "i18n:widget_refresh", ToolbarTitle: "i18n:widget_refresh" }
  ];
  return {
    InstanceId: instanceId,
    UpdatedAtMs: data.checkedAt,
    Items: [
      { Id: "installed", Title: "i18n:widget_installed", Accessories: [{ Text: String(data.installed) }], ActionId: "installed" },
      { Id: "updates", Title: "i18n:widget_updates", Accessories: [{ Text: data.updates ? `↑ ${data.updates}` : "0", Tone: data.updates ? "positive" : "neutral" }], ActionId: "updates" },
      { Id: "checked", Title: error ? "i18n:widget_cached_error" : checked, ActionId: "refresh" }
    ],
    Actions: actions,
    CardActionIds: ["refresh"]
  };
}
class ManifestError extends Error {
  key: string;
  field: string;
  constructor(key, field = "") {
    super(key);
    this.key = key;
    this.field = field;
  }
}
function parseManifest(text, { allowEmpty = false } = {}) {
  const fail = (key: string, field = ""): never => { throw new ManifestError(key, field); };
  if (typeof text !== "string" || !text.trim()) fail("manifest_error_empty");
  if (Buffer.byteLength(text, "utf8") > 5 * 1024 * 1024) fail("manifest_error_size");
  let data;
  try { data = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { fail("manifest_error_syntax"); }
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!object(data)) fail("manifest_error_object");
  for (const key of ["$schema", "CreationDate"]) {
    if (data[key] !== undefined && typeof data[key] !== "string") fail("manifest_error_package_field", key);
  }
  if (!Array.isArray(data.Sources)) fail("manifest_error_sources");
  if (!allowEmpty && !data.Sources.length) fail("manifest_error_no_packages");
  if (data.WinGetVersion !== undefined && (typeof data.WinGetVersion !== "string" || !/^\d+\.\d+\.\d+(?:-preview)?$/.test(data.WinGetVersion))) fail("manifest_error_version", "WinGetVersion");
  const schema = typeof data.$schema === "string" ? data.$schema : "";
  const legacy = /packages\.schema\.1\.0\.json(?:[?#].*)?$/i.test(schema);
  if (legacy && data.WinGetVersion === undefined) fail("manifest_error_version", "WinGetVersion");
  let total = 0;
  data.Sources.forEach((source, i) => {
    const base = `Sources[${i}]`;
    if (!object(source) || !object(source.SourceDetails)) fail("manifest_error_source_details", `${base}.SourceDetails`);
    for (const key of ["Name", "Identifier", "Argument", "Type"]) {
      if (typeof source.SourceDetails[key] !== "string") fail("manifest_error_source_details", `${base}.SourceDetails.${key}`);
    }
    if (!Array.isArray(source.Packages) || !source.Packages.length) fail("manifest_error_packages", `${base}.Packages`);
    source.Packages.forEach((pkg, j) => {
      const field = `${base}.Packages[${j}]`;
      const idKey = legacy ? "Id" : "PackageIdentifier";
      if (!object(pkg) || typeof pkg[idKey] !== "string" || !pkg[idKey].trim()) fail("manifest_error_package_id", `${field}.${idKey}`);
      for (const key of ["Version", "Channel", "InitialOverrideArguments", "InitialCustomSwitches"]) {
        if (pkg[key] !== undefined && typeof pkg[key] !== "string") fail("manifest_error_package_field", `${field}.${key}`);
      }
      if (pkg.Scope !== undefined && !["user", "machine"].includes(pkg.Scope)) fail("manifest_error_scope", `${field}.Scope`);
      total++;
    });
  });
  if (!allowEmpty && !total) fail("manifest_error_no_packages");
  return data;
}
async function temporaryManifest(task) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wox-winget-"));
  const file = path.join(dir, "manifest.json");
  try { return await task(file); }
  finally {
    await fs.unlink(file).catch(error => { if (error.code !== "ENOENT") throw error; });
    await fs.rmdir(dir);
  }
}
function importWindowTree(state: ImportWindowState) {
  return {
    version: 1,
    root: {
      type: "column",
      props: { style: { padding: 20, gap: 12, alignItems: "stretch" } },
      children: [
        { type: "text", key: "title", props: { text: "i18n:menu_import", style: { fontSize: "$fontTitle", fontWeight: "semibold" } } },
        { type: "text", key: "help", props: { text: "i18n:import_window_help", style: { color: "$textSecondary" } } },
        {
          type: "form", key: "import-form",
          props: { onSubmit: { $handler: "submit" }, submitting: state.busy, style: { gap: 12, alignItems: "stretch" } },
          children: [
            { type: "text-field", key: "manifest", props: { name: "manifest", label: "JSON", placeholder: "i18n:import_placeholder", maxLines: 14, autofocus: true, required: true, error: state.fieldError || "", style: { width: 660 } } },
            { type: "text", key: "status", props: { text: state.status || "", style: { color: state.statusError ? "$error" : "$textSecondary" } } },
            { type: "row", key: "buttons", props: { style: { gap: 8, justifyContent: "end" } }, children: [
              { type: "button", key: "cancel", props: { label: "i18n:import_cancel", onPress: { $handler: "cancel" } } },
              { type: "submit", key: "submit", props: { label: state.validatedText === null ? "i18n:import_check" : "i18n:import_install", variant: "primary" } }
            ] }
          ]
        }
      ]
    }
  };
}
async function performImport(ctx, text) {
  if (operationInProgress) throw new Error(await translate(ctx, "operation_busy"));
  operationInProgress = true;
  try {
    await api.Notify(ctx, await translate(ctx, "import_started"));
    await temporaryManifest(async file => {
      await fs.writeFile(file, text, { encoding: "utf8", flag: "wx" });
      await run(["import", "--import-file", file, "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"], 0);
    });
    await api.Notify(ctx, await translate(ctx, "import_completed"));
  } finally {
    invalidatePackageCache();
    await invalidateWidget();
    operationInProgress = false;
  }
}
async function openImportWindow(ctx, importer = performImport) {
  if (!api || typeof api.CreateWindow !== "function") throw new Error("Wox window API is unavailable");
  const state: ImportWindowState = { validatedText: null, fieldError: "", status: "", statusError: false, busy: false, closed: false };
  let window = null;
  const update = async (eventCtx, documentID) => {
    if (!window || state.closed) return;
    const result = await window.Content.Update(eventCtx, { Data: JSON.stringify(importWindowTree(state)), DocumentID: documentID });
    if (result && result.Success === false) throw new Error(result.ErrMsg || "Could not update import window");
  };
  const onEvent = async (eventCtx, event) => {
    if (event.Type === "closed") { state.closed = true; state.validatedText = null; return; }
    if (event.Type !== "woxview_event" || state.closed || !window) return;
    const { Handler, Args } = event.Data || {};
    if (Handler === "cancel") { await window.Close(eventCtx, {}); return; }
    if (Handler !== "submit" || state.busy) return;
    const value = Args && Args[0] && Args[0].manifest;
    const text = typeof value === "string" ? value : "";
    let data;
    try { data = parseManifest(text); }
    catch (error) {
      state.validatedText = null;
      state.status = "";
      state.fieldError = await translate(eventCtx, error.key || "manifest_error_syntax", { field: error.field || "" });
      await update(eventCtx, event.DocumentID);
      return;
    }
    if (state.validatedText !== text) {
      state.validatedText = text;
      state.fieldError = "";
      state.statusError = false;
      state.status = await translate(eventCtx, "import_ready", { packages: data.Sources.reduce((sum, source) => sum + source.Packages.length, 0), sources: data.Sources.length });
      await update(eventCtx, event.DocumentID);
      return;
    }
    state.busy = true;
    state.status = await translate(eventCtx, "import_in_progress");
    state.statusError = false;
    await update(eventCtx, event.DocumentID);
    try {
      await importer(eventCtx, text);
      state.validatedText = null;
      if (!state.closed) await window.Close(eventCtx, {});
    } catch (error) {
      state.validatedText = null;
      state.statusError = true;
      state.status = await translate(eventCtx, "import_partial_failure", { error: (error.details || error.message || "").slice(0, 250) });
      state.busy = false;
      await update(eventCtx, event.DocumentID);
    }
  };
  const created = await api.CreateWindow(ctx, {
    Window: { Title: await translate(ctx, "menu_import"), Presentation: "window", Width: 740, Height: 540, MinWidth: 720, MinHeight: 500, Focusable: true, Resizable: true },
    Content: { Type: "woxview", Data: JSON.stringify(importWindowTree(state)) },
    OnEvent: onEvent
  });
  if (!created.Success || !created.Window) throw new Error(created.ErrMsg || "Could not open import window");
  window = created.Window;
  const shown = await window.Show(ctx, { Activate: true });
  if (shown && shown.Success === false) throw new Error(shown.ErrMsg || "Could not show import window");
}
function transferResult(kind) {
  return {
    Title: `i18n:menu_${kind}`,
    SubTitle: `i18n:menu_${kind}_description`,
    Icon: icon,
    Actions: kind === "export" ? [{
      Name: "i18n:copy_export", IsDefault: true, PreventHideAfterAction: true,
      Action: async ctx => {
        if (operationInProgress) { await api.Notify(ctx, await translate(ctx, "operation_busy")); return; }
        operationInProgress = true;
        try {
          await api.Notify(ctx, await translate(ctx, "export_started"));
          await temporaryManifest(async file => {
            await run(["export", "--output", file, "--accept-source-agreements", "--disable-interactivity"], 0);
            const json = await fs.readFile(file, "utf8");
            parseManifest(json, { allowEmpty: true });
            await api.Copy(ctx, { type: "text", text: json });
          });
          await api.Notify(ctx, await translate(ctx, "export_copied"));
        } catch (e) {
          await api.Notify(ctx, await translate(ctx, "operation_failed", { name: await translate(ctx, "menu_export"), error: (e.details || e.message).slice(0, 250) }));
        } finally { operationInProgress = false; }
      }
    }] : [{
      Name: "i18n:menu_import", IsDefault: true, PreventHideAfterAction: true,
      Action: async ctx => {
        try { await openImportWindow(ctx); }
        catch (error) { await api.Notify(ctx, await translate(ctx, "import_window_failed", { error: (error.message || "").slice(0, 200) })); }
      }
    }]
  };
}
function confirmationForm(key, args) {
  return {
    Title: `i18n:menu_${key}`, SubTitle: `i18n:confirm_${key}`, Icon: icon,
    Actions: [{ Type: "form", Name: `i18n:menu_${key}`, IsDefault: true, PreventHideAfterAction: true,
      Form: [{ Type: "textbox", Value: { Key: "confirm", Label: "i18n:confirm_field", DefaultValue: "", MaxLines: 1 }, DisabledInPlatforms: [], IsPlatformSpecific: false }],
      OnSubmit: async (ctx, actionContext) => {
        if ((actionContext.Values.confirm || "").trim().toUpperCase() !== "YES") { await api.Notify(ctx, await translate(ctx, "confirmation_needed")); return; }
        await operation(ctx, args, await translate(ctx, `menu_${key}`));
      }
    }]
  };
}
async function packageResult(ctx, pkg: WinGetPackage, mode: PackageMode, labels) {
  const canUpgrade = !!pkg.available && /^[\w][\w.+{}-]*$/.test(pkg.id) && ["winget", "msstore"].includes(pkg.source.toLowerCase());
  const title = pkg.name;
  const subtitle = `${pkg.id} · ${pkg.version}${pkg.available ? ` → ${pkg.available}` : ""}`;
  const result: import('@wox-launcher/wox-plugin').Result = {
    Title: title,
    SubTitle: subtitle,
    Icon: icon,
    Id: randomUUID(),
    Tails: canUpgrade ? [{ Type: "image", Image: updateArrow, Tooltip: "i18n:label_available" }] : [],
    Preview: previewFor(pkg, labels)
  };
  const safeSource = ["winget", "msstore"].includes(pkg.source.toLowerCase());
  const safeId = /^[\w][\w.+{}-]*$/.test(pkg.id) && !pkg.id.includes("...");
  const actions = [];
  if (safeId && safeSource) {
    actions.push({ Name: "i18n:action_details", PreventHideAfterAction: true, Action: async actionCtx => {
      try {
        const output = await run(["show", "--id", pkg.id, "--exact", "--source", pkg.source, "--accept-source-agreements", "--disable-interactivity"]);
        await api.UpdateResult(actionCtx, { Id: result.Id, Preview: previewFor(pkg, labels, output.slice(0, 12000)) });
      } catch (e) { await api.Notify(actionCtx, await translate(actionCtx, "operation_failed", { name: pkg.name, error: (e.details || e.message).slice(0, 250) })); }
    }});
  }
  if (mode !== "search" && safeId && safeSource) {
    actions.push({ Type: "form", Name: "i18n:action_uninstall", PreventHideAfterAction: true,
      Form: [{ Type: "textbox", Value: { Key: "confirm", Label: "i18n:confirm_uninstall_field", DefaultValue: "", MaxLines: 1 }, DisabledInPlatforms: [], IsPlatformSpecific: false }],
      OnSubmit: async (actionCtx, actionContext) => {
        if ((actionContext.Values.confirm || "").trim().toUpperCase() !== "YES") { await api.Notify(actionCtx, await translate(actionCtx, "confirmation_needed")); return; }
        await operation(actionCtx, ["uninstall", "--id", pkg.id, "--exact", "--source", pkg.source, "--disable-interactivity"], pkg.name);
      }
    });
  }
  if (safeId && safeSource) {
    const common = ["--id", pkg.id, "--exact", "--source", pkg.source, "--accept-source-agreements", "--disable-interactivity"];
    actions.push({ Name: "i18n:action_download", Action: async actionCtx => operation(actionCtx, ["download", ...common, "--accept-package-agreements"], pkg.name) });
    if (mode !== "search") {
      actions.push({ Name: "i18n:action_repair", Action: async actionCtx => operation(actionCtx, ["repair", ...common, "--accept-package-agreements"], pkg.name) });
      actions.push({ Name: "i18n:action_pin", Action: async actionCtx => operation(actionCtx, ["pin", "add", ...common], pkg.name) });
      actions.push({ Name: "i18n:action_unpin", Action: async actionCtx => operation(actionCtx, ["pin", "remove", ...common], pkg.name) });
    }
  }
  if ((mode === "list" || mode === "upgrade") && !canUpgrade) { result.Actions = actions; return result; }
  const verb = mode === "search" ? "install" : "upgrade";
  const args = [verb, "--id", pkg.id, "--exact", "--disable-interactivity"];
  if (mode === "search") args.push("--source", "winget", "--accept-package-agreements", "--accept-source-agreements");
  if (mode === "upgrade") args.push("--source", pkg.source, "--accept-package-agreements", "--accept-source-agreements");
  result.Actions = [{ Name: `i18n:action_${verb}`, IsDefault: true, Action: async actionCtx => operation(actionCtx, args, pkg.name) }, ...actions];
  return result;
}
const plugin = {
  async init(ctx, params) {
    api = params.API;
    widgetData = null;
    widgetCachePath = null;
    if (typeof api.GetCacheFolder === "function") {
      try {
        const folder = await api.GetCacheFolder(ctx);
        if (folder) {
          widgetCachePath = path.join(folder, "widget-counts.json");
          const value = JSON.parse(await fs.readFile(widgetCachePath, "utf8"));
          if (validWidgetData(value)) widgetData = value;
        }
      } catch { /* Missing or invalid cache is rebuilt on demand. */ }
    }
  },
  async getWidgetSnapshots(ctx, option) {
    const instances = (option.Instances || []).filter(item => item.WidgetId === "winget-status");
    if (!instances.length) return { Snapshots: [] };
    let data;
    let failed = false;
    try { data = await refreshWidget(ctx, option.Reason === "manual"); }
    catch { failed = true; data = widgetData; }
    if (!data) return { Snapshots: instances.map(item => ({ InstanceId: item.InstanceId, Error: "i18n:widget_failed" })) };
    const checked = await translate(ctx, "widget_checked", { time: new Date(data.checkedAt).toLocaleString() });
    return { Snapshots: instances.map(item => widgetSnapshot(item.InstanceId, data, checked, failed)) };
  },
  async runWidgetAction(ctx, option) {
    if (option.WidgetId !== "winget-status") return { Success: false };
    if (option.ActionId === "refresh") {
      try { await refreshWidget(ctx, true); return { Success: true }; }
      catch { await api.Notify(ctx, await translate(ctx, "widget_failed")); return { Success: false }; }
    }
    if (option.ActionId === "installed" || option.ActionId === "updates") {
      await api.ChangeQuery(ctx, { QueryType: "input", QueryText: `winget ${option.ActionId} ` });
      return { Success: true };
    }
    return { Success: false };
  },
  async query(ctx, query) {
    const text = [query.Command || "", query.Search || ""].filter(Boolean).join(" ").trim();
    if (!text) {
      const rows = menu();
      populateMenuUpdateCount(ctx, rows);
      return { Results: rows };
    }
    if (/^(import|export)$/i.test(text)) return { Results: [transferResult(text.toLowerCase())] };
    if (/^upgrade-all$/i.test(text)) return { Results: [confirmationForm("upgrade_all", ["upgrade", "--all", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"])] };
    const match = /^(installed|updates)(?:\s+(.*))?$/i.exec(text);
    const search = /^search(?:\s+(.*))?$/i.exec(text);
    if (!match && !search) return { Results: commandSuggestions(text) };
    const mode = match ? (match[1].toLowerCase() === "updates" ? "upgrade" : "list") : "search";
    const term = match ? (match[2] || "").trim() : (search[1] || "").trim();
    if (mode === "search" && term.length < 2) return { Results: [info("i18n:search_prompt", "i18n:search_prompt_description")] };
    const key = `${mode}:${mode === "search" ? term.toLowerCase() : ""}`;
    try {
      let entry = mode === "upgrade" ? await getUpgradeEntry() : cache.get(key);
      if (!entry || Date.now() - entry.time > TTL) {
        const args = mode === "search" ? ["search", "--query", term, "--source", "winget", "--accept-source-agreements", "--disable-interactivity"] : [mode, "--disable-interactivity", "--accept-source-agreements"];
        entry = { time: Date.now(), packages: parseTable(await run(args), mode) };
        cache.set(key, entry);
        if (cache.size > 50) cache.delete(cache.keys().next().value);
      }
      const filter = mode === "search" ? "" : term.toLowerCase();
      const packages = entry.packages.filter(p => !filter || `${p.name} ${p.id}`.toLowerCase().includes(filter));
      if (!packages.length) return { Results: [info("i18n:no_packages", "i18n:no_packages_description")] };
      const [name, id, version, available, source, property, value] = await Promise.all(["label_name", "label_id", "label_version", "label_available", "label_source", "label_property", "label_value"].map(key => translate(ctx, key)));
      return { Results: await Promise.all(packages.map(p => packageResult(ctx, p, mode, { name, id, version, available, source, property, value }))), Layout: { ResultPreviewWidthRatio: 0.45 } };
    } catch (e) {
      return { Results: [wingetErrorResult(e)] };
    }
  }
};
export { plugin, parseTable, previewFor, parseManifest, importWindowTree, openImportWindow, widgetSnapshot, wingetUnavailable, wingetErrorResult, updateCountTails, populateMenuUpdateCount };

