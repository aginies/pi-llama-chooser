/**
 * Llama Chooser Extension
 *
 * Manages remote llama.cpp servers and exposes their models as selectable Pi
 * models under the "llama-chooser" provider. Includes a TPS (tokens/second)
 * speed tracker in the footer.
 *
 * Servers are persisted in ~/.pi/agent/llama-chooser-servers.json
 * (override the path with the LLAMA_CHOOSER_STORAGE env var).
 *
 * Streaming is delegated to Pi's built-in OpenAI Chat Completions adapter
 * (llama.cpp is OpenAI-compatible), so message conversion, tool handling,
 * usage accounting, and cancellation all use Pi's standard behavior. Each
 * model is routed to its server via a per-model baseUrl.
 *
 * Commands:
 *   /llama-chooser config             - Open the interactive server menu
 *   /llama-chooser config <subcmd>    - CLI config subcommands (for scripting)
 *   /llama-chooser list [server]      - List models from a server (or all enabled)
 *
 * Models from enabled servers appear under the "llama-chooser" provider in
 * /model. Each model id is "<server> / <model-basename> (<quant>)" so a model
 * loaded on two servers yields two selectable rows; the per-model baseUrl is
 * what actually routes the request. With `config dedup on`, identical models
 * are merged into one "<model>@<server1>|<server2>" row that routes to the
 * first online server instead. The footer shows the compact id.
 *
 * Preferences (currently `dedupModels`) live in a JSON sidecar next to the
 * server file, e.g. ~/.pi/agent/llama-chooser-servers-settings.json.
 *
 * TPS display (footer):
 *   Shows prefill and generation speed while streaming, e.g.
 *   "⚡ 450t/s 🔥 85.3t/s". Updates ~every 100ms during a stream.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionCommandContext,
	ProviderConfig,
	ProviderModelConfig,
	SessionStartEvent,
	SessionShutdownEvent,
	MessageUpdateEvent,
	MessageEndEvent,
	TurnEndEvent,
	ModelSelectEvent,
} from "@earendil-works/pi-coding-agent";
import { streamSimple as compatStreamSimple } from "@earendil-works/pi-ai/compat";
import type { AnyModel, RefreshModelsContext } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	validateName,
	validateHost,
	validatePort,
	validateServerArgs,
	type ServerEndpoint,
} from "./helper.ts";
import {
	readSettings,
	writeSettings,
	settingsPathFor,
	resetSettingsCache,
	type LlamaChooserSettings,
} from "./settings.ts";
import { createSpeedTracker, type SpeedDeps } from "./speed.ts";

// =============================================================================
// Types
// =============================================================================

export interface LlamaServer {
	name: string;
	host: string;
	port: number;
	protocol: "http" | "https";
	enabled: boolean;
	/** Optional API key sent as `Authorization: Bearer <key>` for this server. */
	apiKey?: string;
	/** Override context window for all models on this server (0 = use model default). */
	contextOverride?: number;
}

export interface LlamaModel {
	id: string;
	name?: string;
	object?: string;
	owned_by?: string;
	/** Gufo: context length at top level. */
	context_length?: number;
	/**
	 * Input modalities the server reports for this model. llama-swap echoes
	 * what the engine declared for itself, or what the entry's `capabilities`
	 * block asserts; a plain llama.cpp `/v1/models` listing carries neither.
	 */
	architecture?: {
		input_modalities?: string[];
	};
	/** llama-swap's capabilities block, e.g. `{ vision: true }`. */
	capabilities?: {
		vision?: boolean;
	};
	meta?: {
		n_ctx?: number;
		n_ctx_train?: number;
		/** llama.cpp: quantization level, e.g. "Q6_K", "Q4_K_M". */
		ftype?: string;
		/** File size in bytes (llama.cpp puts this inside meta). */
		size?: number;
		friendly_name?: string;
	};
}

/** Pre-compiled regex for GGUF quantization extraction. */
const QUANT_RE = /(Q[0-9]_[A-Z0-9_]+|IQ[0-9]_[A-Z0-9_]+|B?F[0-9]+[BE]?)/;

// =============================================================================
// Constants
// =============================================================================

const PROVIDER_ID = "llama-chooser";
const STORAGE_PATH =
	process.env.LLAMA_CHOOSER_STORAGE ??
	path.join(os.homedir(), ".pi", "agent", "llama-chooser-servers.json");
/** Preferences sidecar next to the server file. */
const SETTINGS_PATH = settingsPathFor(STORAGE_PATH);
const DEFAULT_CONTEXT_WINDOW = 32_768;
const DEFAULT_MAX_TOKENS = 4_096;
const FETCH_TIMEOUT_MS = 10_000;
const PING_TIMEOUT_MS = 1_500;
/** Cache TTL for model fetch results (60s). */
const MODEL_CACHE_TTL = 60_000;
/** Cache TTL for ping results (30s). */
const PING_CACHE_TTL = 30_000;
/** Separator used in model IDs to link a model back to its server. */
const SERVER_SEP = " / ";

// =============================================================================
// Cached state
// =============================================================================

/** In-memory server cache. Re-read from disk when file changes or cache is empty. */
let serversCache: LlamaServer[] | null = null;
let serversMtime = 0;
let serversSize = -1;

/** Per-server model cache: key = "host:port". */
const modelCache = new Map<string, { models: LlamaModel[]; fetchedAt: number }>();

/** Per-server ping cache: key = "host:port". */
const pingCache = new Map<string, { online: boolean; fetchedAt: number }>();

// =============================================================================
// Storage
// =============================================================================

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function loadServers(): LlamaServer[] {
	try {
		if (fs.existsSync(STORAGE_PATH)) {
			const stat = fs.statSync(STORAGE_PATH);
			if (serversCache !== null && stat.mtimeMs === serversMtime && stat.size === serversSize) {
				return serversCache;
			}
			const parsed = JSON.parse(fs.readFileSync(STORAGE_PATH, "utf-8"));
			if (Array.isArray(parsed)) {
				serversCache = parsed.filter((s): s is LlamaServer =>
					typeof s === "object" &&
					s !== null &&
					typeof s.name === "string" &&
					typeof s.host === "string" &&
					typeof s.port === "number" &&
					(s.protocol === "http" || s.protocol === "https"),
				);
				serversMtime = stat.mtimeMs;
				serversSize = stat.size;
				return serversCache;
			}
		} else {
			serversCache = [];
			serversMtime = 0;
			serversSize = -1;
			return serversCache;
		}
	} catch (error) {
		console.error(`llama-chooser: failed to load servers: ${errorMessage(error)}`);
	}
	if (serversCache !== null) return serversCache;
	serversCache = [];
	return serversCache;
}

export function saveServers(servers: LlamaServer[]): void {
	try {
		const dir = path.dirname(STORAGE_PATH);
		fs.mkdirSync(dir, { recursive: true });
		const tmpPath = `${STORAGE_PATH}.tmp`;
		fs.writeFileSync(tmpPath, JSON.stringify(servers, null, 2), {
			encoding: "utf-8",
			mode: 0o600,
		});
		fs.renameSync(tmpPath, STORAGE_PATH);
		serversCache = servers; // update in-memory cache
		try {
			const stat = fs.statSync(STORAGE_PATH);
			serversMtime = stat.mtimeMs;
			serversSize = stat.size;
		} catch {
			serversMtime = Date.now();
			serversSize = -1;
		}
	} catch (error) {
		console.error(`llama-chooser: failed to save servers: ${errorMessage(error)}`);
	}
}

export function findServer(name: string): LlamaServer | undefined {
	return loadServers().find((s) => s.name === name);
}

export function mutateServer(name: string, mutate: (server: LlamaServer) => void): string | null {
	const servers = loadServers();
	const index = servers.findIndex((s) => s.name === name);
	if (index === -1) return `Server "${name}" not found.`;
	mutate(servers[index]);
	saveServers(servers);
	return null;
}

export function removeServer(name: string): boolean {
	const servers = loadServers();
	const index = servers.findIndex((s) => s.name === name);
	if (index === -1) return false;
	servers.splice(index, 1);
	saveServers(servers);
	return true;
}

// =============================================================================
// Server URLs + HTTP
// =============================================================================

export function getServerUrl(server: ServerEndpoint): string {
	return `${server.protocol}://${server.host}:${server.port}`;
}

export function getInferenceUrl(server: ServerEndpoint): string {
	return `${getServerUrl(server)}/v1`;
}

async function fetchJson<T>(
	url: string,
	signal?: AbortSignal,
	headers?: Record<string, string>,
): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	if (signal) {
		if (signal.aborted) controller.abort();
		else signal.addEventListener("abort", () => controller.abort(), { once: true });
	}
	try {
		const res = await fetch(url, { signal: controller.signal, headers });
		if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
		return (await res.json()) as T;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Fetch models from a server, with caching (TTL: 60s).
 * Pass `force: true` to bypass the cache.
 */
async function fetchModels(
	server: LlamaServer,
	signal?: AbortSignal,
	force = false,
): Promise<LlamaModel[]> {
	const key = getServerUrl(server);
	const cached = modelCache.get(key);
	if (!force && cached && Date.now() - cached.fetchedAt < MODEL_CACHE_TTL) {
		return cached.models;
	}
	const headers: Record<string, string> = {};
	if (server.apiKey) {
		headers["Authorization"] = `Bearer ${server.apiKey}`;
	}
	const data = await fetchJson<{ data?: LlamaModel[] }>(
		`${getInferenceUrl(server)}/models`,
		signal,
		headers,
	);
	const models = Array.isArray(data.data)
		? data.data.filter(
				(m): m is LlamaModel =>
					typeof m === "object" && m !== null && typeof m.id === "string",
			)
		: [];
	modelCache.set(key, { models, fetchedAt: Date.now() });
	return models;
}

// =============================================================================
// Display helpers
// =============================================================================

export function basename(s: string): string {
	const base = s.split(/[\\/]/).pop() ?? s;
	return base.replace(/\.(gguf|bin|pt|pth|safetensors)$/i, "");
}

/**
 * Extract quantization level from a model name/ID.
 * Handles patterns like "Q4_K_M", "Q8_0", "Q6_K", "IQ2_XXS", etc.
 * Falls back to null if no quantization pattern is found.
 */
export function extractQuant(modelId: string): string | null {
	const match = modelId.match(QUANT_RE);
	return match ? match[1] : null;
}

/** Format context size for display: 32768 → "32K", 524288 → "512K". */
export function formatCtxSize(ctx: number): string {
	if (ctx >= 1_000_000) return `${Math.round(ctx / 1_000_000)}M`;
	if (ctx >= 10_000) return `${Math.round(ctx / 1_000)}K`;
	return String(ctx);
}

/** Format file size for display: 4294967296 → "4.0 GB". */
export function formatFileSize(bytes: number): string {
	if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`;
	if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(0)} MB`;
	if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(0)} KB`;
	return `${bytes} B`;
}

// =============================================================================
// Model configuration
// =============================================================================

/** Render a model as "<basename>" or "<basename> (<quant>)" — the display used by both the catalog name and the cached-model lookup. */
function displayLabel(basename_: string, quant: string | null | undefined): string {
	return quant ? `${basename_} (${quant})` : basename_;
}

/**
 * Input modalities a model listing declares. Image input is opt-in per model:
 * it arrives as `architecture.input_modalities` containing `"image"`, or as
 * `capabilities.vision` (both llama-swap shapes). Everything else — a plain
 * llama.cpp listing, an audio-input model — stays text-only.
 */
function modelInputs(model: LlamaModel): ("text" | "image")[] {
	if (model.capabilities?.vision === true) return ["text", "image"];
	const modalities = model.architecture?.input_modalities;
	if (Array.isArray(modalities) && modalities.includes("image")) return ["text", "image"];
	return ["text"];
}

export function toModelConfig(server: LlamaServer, model: LlamaModel): ProviderModelConfig {
	const name = basename(model.id);
	// meta.ftype from llama.cpp, or extract from model ID as fallback (Gufo).
	const quant = model.meta?.ftype ?? extractQuant(model.id);
	// Gufo puts context_length at top level; llama.cpp puts n_ctx inside meta.
	const ctxSize = model.context_length ?? model.meta?.n_ctx;
	const displayName = displayLabel(name, quant);
	const ctxOverride =
		server.contextOverride !== undefined && server.contextOverride > 0
			? server.contextOverride
			: undefined;
	return {
		id: `${server.name}${SERVER_SEP}${displayName}`,
		name: `${server.name} / ${displayName}`,
		api: "openai-completions",
		baseUrl: getInferenceUrl(server),
		input: modelInputs(model),
		reasoning: false,
		contextWindow: ctxOverride ?? ctxSize ?? DEFAULT_CONTEXT_WINDOW,
		maxTokens: ctxOverride ?? ctxSize ?? DEFAULT_MAX_TOKENS,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			supportsUsageInStreaming: true,
			supportsStrictMode: false,
			maxTokensField: "max_tokens",
		},
	};
}

async function collectModelConfigs(signal?: AbortSignal): Promise<ProviderModelConfig[]> {
	const enabled = loadServers().filter((s) => s.enabled);
	if (enabled.length === 0) return [];

	// Parallel fetch across all enabled servers (skip failures, preserve current semantics).
	const results = await Promise.allSettled(
		enabled.map(async (server) => {
			if (signal?.aborted) return null;
			try {
				const models = await fetchModels(server, signal);
				return models.map((m) => toModelConfig(server, m));
			} catch {
				// Skip unavailable servers; retried on next refresh.
				return null;
			}
		}),
	);

	const configs: ProviderModelConfig[] = [];
	for (const r of results) {
		if (r.status === 'fulfilled' && r.value) configs.push(...r.value);
	}
	return dedupConfigs(configs, dedupModelsEnabled());
}

// =============================================================================
// Provider registration
// =============================================================================

/**
 * Cached model configs returned by refreshModels.
 *
 * Pi calls refreshModels() with allowNetwork: false during local (offline)
 * refreshes — e.g. on every register/unregister — and replaces the live
 * catalog with whatever we return. Returning [] there would wipe the catalog,
 * so we return the cached list instead. A live fetch that comes back empty
 * (server down, no models) keeps the last known-good list so a transient
 * failure never wipes the catalog.
 */
let cachedConfigs: ProviderModelConfig[] = [];

/** Pi API handle, captured at load so config changes can republish the catalog. */
let piApi: ExtensionAPI | undefined;

/** Monotonic counter so a stale background refresh cannot overwrite a newer one. */
let liveRefreshSeq = 0;

/**
 * Server names referenced by a catalog id. Handles the deduplicated format
 * ("<basename>@<server1>|<server2>") and the legacy one ("<server> / <model>").
 * Returns [] when the id format is unrecognised.
 */
export function serverNamesForConfigId(modelId: string): string[] {
	const atIdx = modelId.lastIndexOf("@");
	if (atIdx > 0) {
		return modelId
			.slice(atIdx + 1)
			.split("|")
			.map((name) => name.trim())
			.filter(Boolean);
	}
	const sep = modelId.indexOf(SERVER_SEP);
	if (sep > 0) return [modelId.slice(0, sep).trim()];
	return [];
}

/**
 * Identity of a catalog entry that survives a change of the server list:
 * "<basename>@<server1>|<server2>" and "<server> / <basename>" both reduce to
 * "<basename>".
 */
export function modelKeyFromId(modelId: string): string {
	const atIdx = modelId.lastIndexOf("@");
	if (atIdx > 0) return modelId.slice(0, atIdx);
	const sep = modelId.indexOf(SERVER_SEP);
	return sep > 0 ? modelId.slice(sep + SERVER_SEP.length) : modelId;
}

/**
 * Drop catalog entries whose servers are all disabled or removed, and repoint
 * the survivors at a server that is still enabled. Entries with an
 * unrecognised id format are kept rather than silently lost.
 */
export function pruneConfigs(
	configs: ProviderModelConfig[],
	enabled: LlamaServer[],
): ProviderModelConfig[] {
	const byName = new Map(enabled.map((s) => [s.name, s]));
	const pruned: ProviderModelConfig[] = [];
	for (const cfg of configs) {
		const names = serverNamesForConfigId(cfg.id);
		const remaining = names.flatMap((name) => {
			const server = byName.get(name);
			return server ? [server] : [];
		});
		if (names.length > 0 && remaining.length === 0) continue;
		const target = remaining[0];
		if (!target) {
			pruned.push(cfg);
			continue;
		}
		const baseUrl = getInferenceUrl(target);
		pruned.push(cfg.baseUrl === baseUrl ? cfg : { ...cfg, baseUrl });
	}
	return pruned;
}

/**
 * Keep only catalog entries that have at least one online server, so a
 * disabled or offline server never lists models. A deduplicated entry
 * ("<basename>@<server1>|<server2>") survives when any candidate server is
 * online. Entries with an unrecognised id format are kept rather than
 * silently lost.
 */
export async function filterOnlineConfigs(
	configs: ProviderModelConfig[],
	enabled: LlamaServer[],
	signal?: AbortSignal,
): Promise<ProviderModelConfig[]> {
	if (configs.length === 0) return [];
	const online = new Set<string>();
	await Promise.all(
		enabled.map(async (server) => {
			if (signal?.aborted) return false;
			const up = await pingServer(server);
			if (up) online.add(server.name);
			return up;
		}),
	);
	return configs.filter((cfg) => {
		const names = serverNamesForConfigId(cfg.id);
		if (names.length === 0) return true;
		return names.some((name) => online.has(name));
	});
}

/** Rebuild catalog entries from the per-server model cache (no network). */
function configsFromCache(enabled: LlamaServer[]): ProviderModelConfig[] {
	const configs: ProviderModelConfig[] = [];
	for (const server of enabled) {
		const cached = modelCache.get(getServerUrl(server));
		if (!cached) continue;
		configs.push(...cached.models.map((m) => toModelConfig(server, m)));
	}
	return dedupConfigs(configs, dedupModelsEnabled());
}

/**
 * Catalog matching the servers enabled right now. Prefers regenerating from the
 * per-server model cache (so ids, base URLs and context overrides reflect the
 * current config) and falls back to pruning the last published list when a
 * server has no cached models.
 */
function rebuildCatalog(): ProviderModelConfig[] {
	const enabled = loadServers().filter((s) => s.enabled);
	if (enabled.length === 0) return [];
	if (enabled.every((s) => modelCache.has(getServerUrl(s)))) {
		const fromCache = configsFromCache(enabled);
		if (fromCache.length > 0) return fromCache;
	}
	return pruneConfigs(cachedConfigs, enabled);
}

/** Drop cached model and ping data for servers that are no longer enabled. */
function pruneModelCaches(): void {
	const enabledUrls = new Set(
		loadServers()
			.filter((s) => s.enabled)
			.map((s) => getServerUrl(s)),
	);
	for (const key of [...modelCache.keys()]) {
		if (!enabledUrls.has(key)) modelCache.delete(key);
	}
	for (const key of [...pingCache.keys()]) {
		if (!enabledUrls.has(key)) pingCache.delete(key);
	}
}

/** Forget cached model/ping data for one server (e.g. after editing it). */
function invalidateServerCaches(server: ServerEndpoint): void {
	const key = getServerUrl(server);
	modelCache.delete(key);
	pingCache.delete(key);
}

/** Hand the current catalog to Pi so /model updates without a restart. */
function publishCatalog(): void {
	if (!piApi) return;
	try {
		piApi.registerProvider(PROVIDER_ID, llamaProviderConfig(cachedConfigs));
	} catch (error) {
		console.error(`llama-chooser: failed to update the model catalog: ${errorMessage(error)}`);
	}
}

/**
 * Fetch models from every enabled server and publish the result. Failures keep
 * the already-published (pruned) catalog.
 */
async function liveRefreshCatalog(): Promise<void> {
	const seq = ++liveRefreshSeq;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS + 5_000);
	try {
		const fresh = await collectModelConfigs(controller.signal);
		if (seq !== liveRefreshSeq) return;
		cachedConfigs = fresh.length > 0 ? fresh : rebuildCatalog();
		publishCatalog();
	} catch (error) {
		if (seq === liveRefreshSeq) {
			console.error(`llama-chooser: model refresh failed: ${errorMessage(error)}`);
		}
	} finally {
		clearTimeout(timer);
	}
}

/** Options for {@link afterConfigChange}. */
export interface ConfigChangeOptions {
	/** Re-read models over the network (after add/edit/enable). */
	live?: boolean;
	/** UI used to warn when the selected model leaves the catalog. */
	ui?: Ui;
	/** Model selected in this session, when it belongs to our provider. */
	currentModelId?: string;
}

/**
 * Re-sync the catalog after any config change and publish it to Pi right away,
 * so enabling/disabling/removing a server takes effect without restarting pi
 * or reopening /model.
 */
function afterConfigChange(options: ConfigChangeOptions = {}): void {
	const previousIds = cachedConfigs.map((c) => c.id);
	pruneModelCaches();
	cachedConfigs = rebuildCatalog();
	publishCatalog();
	const warn = () => warnIfModelLost(options, previousIds);
	if (options.live) void liveRefreshCatalog().then(warn, warn);
	else warn();
}

/** Tell the user when the model they are using just left the catalog. */
function warnIfModelLost(options: ConfigChangeOptions, previousIds: string[]): void {
	const { ui, currentModelId } = options;
	if (!ui || !currentModelId) return;
	const key = modelKeyFromId(currentModelId);
	if (!previousIds.some((id) => modelKeyFromId(id) === key)) return;
	if (cachedConfigs.some((c) => modelKeyFromId(c.id) === key)) return;
	ui.notify(
		'The selected model is no longer available (its server was disabled or removed). Use /model to pick another one.',
		"warning",
	);
}

/**
 * Shared refreshModels callback. Live fetches (allowNetwork: true) update the
 * cache, persist the catalog via context.publish, and return the fresh list;
 * offline refreshes rebuild the catalog from the current config so models of
 * disabled/removed servers disappear at once.
 *
 * Pi never runs a live refresh for one-shot commands such as `pi
 * --list-models`: the process starts, refreshModels runs offline, and the
 * snapshot is printed. A fresh process has no in-memory cache, so the offline
 * path falls back to the catalog persisted by the last live refresh (from any
 * interactive session), pruned against the servers enabled right now. The
 * offline path then drops entries whose servers are offline right now, so a
 * disabled or unreachable server never lists models.
 *
 * A live fetch that comes back empty (server down, no models) keeps the last
 * known-good list so a transient failure never wipes the catalog — except when
 * no servers are enabled at all: that means the catalog should be empty, so
 * the cache is cleared and the persisted entry dropped.
 */
export async function refreshModels(context: RefreshModelsContext): Promise<ProviderModelConfig[]> {
	const enabled = loadServers().filter((s) => s.enabled);
	// `publish` is part of Pi's refresh contract; guard for test contexts that
	// omit it.
	const publish = context.publish;
	if (enabled.length === 0) {
		// No enabled servers: clear the cache so stale entries don't survive
		// removing/disabling the last server, and drop the persisted catalog
		// so fresh processes (e.g. `pi --list-models`) don't list it either.
		cachedConfigs = [];
		await publish?.({ persist: null });
		return cachedConfigs;
	}
	if (!context.allowNetwork) {
		cachedConfigs = rebuildCatalog();
		// Fresh processes (e.g. `pi --list-models`) have no in-memory cache;
		// fall back to the catalog persisted by the last live refresh, pruned
		// to the servers enabled right now.
		if (cachedConfigs.length === 0 && context.stored?.models?.length) {
			cachedConfigs = pruneConfigs([...context.stored.models] as ProviderModelConfig[], enabled);
		}
		// A server that is offline right now never lists models, even if the
		// cached/stored catalog still names it.
		cachedConfigs = await filterOnlineConfigs(cachedConfigs, enabled, context.signal);
		return cachedConfigs;
	}
	const fresh = await collectModelConfigs(context.signal);
	cachedConfigs = fresh.length > 0 ? fresh : rebuildCatalog();
	// Persist so offline consumers in fresh processes (e.g. `pi --list-models`)
	// can list the last known catalog. The store types entries as AnyModel[];
	// the configs round-trip fine (persisted models without `type` read back
	// as chat models).
	await publish?.({
		persist: { models: cachedConfigs as AnyModel[], checkedAt: Date.now() },
	});
	return cachedConfigs;
}

/** Current preferences (see settings.ts). Never throws. */
function dedupModelsEnabled(): boolean {
	return readSettings(SETTINGS_PATH).dedupModels;
}

/** Persist a preference change and make it take effect for this session. */
function saveSettings(settings: LlamaChooserSettings): void {
	try {
		writeSettings(SETTINGS_PATH, settings);
	} catch (error) {
		console.error(`llama-chooser: failed to save settings: ${errorMessage(error)}`);
	}
}

/**
 * Deduplicate model configs: identical basenames across servers are merged
 * into a single entry. The model id becomes "<basename>@<server1>|<server2>"
 * and routing tries each server in order until one is online.
 *
 * With `dedupe` false the catalog is left as-is — one entry per server — so
 * the serving machine stays selectable in /model.
 */
export function dedupConfigs(
	configs: ProviderModelConfig[],
	dedupe: boolean,
): ProviderModelConfig[] {
	if (!dedupe) return configs;
	const byBasename = new Map<string, { cfg: ProviderModelConfig; serverName: string }[]>();
	for (const cfg of configs) {
		const slashIdx = cfg.name.lastIndexOf("/");
		const modelName = slashIdx >= 0 ? cfg.name.slice(slashIdx + 1).trim() : cfg.name.trim();
		const serverName = slashIdx >= 0 ? cfg.name.slice(0, slashIdx).trim() : cfg.name;
		const entry = byBasename.get(modelName);
		if (entry) {
			entry.push({ cfg, serverName });
		} else {
			byBasename.set(modelName, [{ cfg, serverName }]);
		}
	}

	const deduped: ProviderModelConfig[] = [];
	for (const [modelName, group] of byBasename) {
		if (group.length === 1) {
			deduped.push(group[0].cfg);
			continue;
		}
		// Merge: first config becomes canonical, server list appended.
		const first = group[0].cfg;
		const serverNames = group.map((g) => g.serverName).filter(Boolean);
		const id = `${modelName}@${serverNames.join("|")}`;
		const name = `${modelName} (${serverNames.join(", ")})`;
		deduped.push({ ...first, id, name });
	}
	return deduped;
}

/**
 * Parse a (possibly deduplicated) model id and return the first online
 * candidate server. Falls back to the first server if none are reachable.
 * Returns undefined when the id format is unrecognised.
 *
 * Supports both the new deduplicated format ("<basename>@<server1>|<server2>")
 * and the legacy format ("<server> / <model>").
 *
 * Uses the synchronous ping cache (30s TTL). If stale, falls back to the
 * first server — the next stream will re-ping and update the cache.
 */
export function serverForModelId(modelId: string): LlamaServer | undefined {
	// Only enabled servers may serve a request, even if a stale model id still
	// names one that was just disabled or removed.
	const enabled = loadServers().filter((s) => s.enabled);
	// Try new deduplicated format first: "<basename>@<server1>|<server2>|..."
	const atIdx = modelId.lastIndexOf("@");
	if (atIdx > 0) {
		const rawServers = modelId.slice(atIdx + 1).split("|");
		const servers: LlamaServer[] = [];
		for (const name of rawServers) {
			const s = enabled.find((candidate) => candidate.name === name.trim());
			if (s) servers.push(s);
		}
		if (servers.length > 0) {
			// Return the first online server (from cache); fall back to the first one.
			for (const s of servers) {
				const key = getServerUrl(s);
				const cached = pingCache.get(key);
				if (cached && cached.online) return s;
			}
			return servers[0];
		}
	}
	// Fall back to legacy format: "<server> / <model>"
	const sep = modelId.indexOf(SERVER_SEP);
	if (sep > 0) {
		return enabled.find((s) => s.name === modelId.slice(0, sep).trim());
	}
	return undefined;
}

/** Reset all in-memory caches (useful for testing). */
export function resetCaches(): void {
	serversCache = null;
	serversMtime = 0;
	serversSize = -1;
	modelCache.clear();
	pingCache.clear();
	cachedConfigs = [];
	resetSettingsCache();
}

/**
 * Ping a server to check if it's reachable, with caching (TTL: 30s).
 * Pass `force: true` to bypass the cache.
 * Disabled servers are never pinged and return false immediately.
 */
export async function pingServer(server: LlamaServer, force = false): Promise<boolean> {
	if (!server.enabled) return false;
	const key = getServerUrl(server);
	const cached = pingCache.get(key);
	if (!force && cached && Date.now() - cached.fetchedAt < PING_CACHE_TTL) {
		return cached.online;
	}
	try {
		const headers: Record<string, string> = {};
		if (server.apiKey) {
			headers["Authorization"] = `Bearer ${server.apiKey}`;
		}
		const url = `${getInferenceUrl(server)}/models`;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
		try {
			const res = await fetch(url, { signal: controller.signal, headers });
			const online = res.status === 200 || res.status === 401;
			pingCache.set(key, { online, fetchedAt: Date.now() });
			return online;
		} finally {
			clearTimeout(timer);
		}
	} catch {
		pingCache.set(key, { online: false, fetchedAt: Date.now() });
		return false;
	}
}

/**
 * Display label for a raw model listing entry, built the same way as the
 * catalog name so the two can be matched exactly.
 */
function displayOfRawModel(model: LlamaModel): string {
	const quant = model.meta?.ftype ?? extractQuant(model.id);
	return displayLabel(basename(model.id), quant);
}

/**
 * Extract the model display label from a catalog config's `name`.
 * Handles both the one-row-per-server form ("server / Qwen2.5 (Q6_K)") and the
 * deduplicated form ("Qwen2.5 (Q6_K) (server1, server2)").
 *
 * The server separator is checked first: a one-row-per-server name can end in a
 * quantifier like "(Q6_K)" which also contains " (", so the dedup rule must not
 * fire before we've ruled out the "server / ..." form.
 */
function displayFromConfigName(configName: string): string {
	// One-row-per-server format: "<server> / <display>".
	const sep = configName.lastIndexOf(SERVER_SEP);
	if (sep > 0) return configName.slice(sep + SERVER_SEP.length).trim();
	// Deduplicated format: "<display> (<server1>, <server2>)". Strip only the
	// trailing "(servers)" group, leaving any "(quant)" in the display intact.
	return configName.replace(/\s*\([^()]*\)$/, "").trim();
}

/**
 * Resolve the real upstream model id for a catalog entry, from that server's
 * cached model listing. Servers that validate the `model` field (e.g. llama-swap
 * routers, OpenAI-compatible gateways) require the exact id they expose on
 * `/v1/models`; the catalog `id` is only a display label, so we look the real
 * one up here and forward it as the wire `model`.
 * Returns undefined (leaving the display id untouched) when the cache is empty
 * or nothing matches, so behaviour degrades to the previous one.
 */
function upstreamModelIdFor(server: LlamaServer, configName: string): string | undefined {
	const cached = modelCache.get(getServerUrl(server));
	if (!cached) return undefined;
	const target = displayFromConfigName(configName);
	const match = cached.models.find((m) => displayOfRawModel(m) === target);
	return match?.id;
}

/**
 * Provider config shared by the initial registration and every catalog
 * republish. `models` publishes a catalog immediately instead of waiting for
 * Pi's next refresh.
 */
export function llamaProviderConfig(models?: ProviderModelConfig[]): ProviderConfig {
	return {
		name: "Llama Chooser",
		api: "openai-completions",
		apiKey: "local",
		...(models ? { models } : {}),
		refreshModels,
		streamSimple: (model, context, options) => {
			const server = serverForModelId(model.id);
			// The catalog's per-model baseUrl points at the first candidate
			// server only; override it so deduplicated models are routed to
			// the (first online) server selected for this id.
			const routed = server ? { ...model, baseUrl: getInferenceUrl(server) } : model;
			// Forward the real upstream model id (e.g. a llama-swap router key) as
			// the `model` field. The catalog id is a display label that servers
			// which validate it would reject, so resolve the exact id from the
			// cached model listing before streaming.
			const upstream = server ? upstreamModelIdFor(server, model.name) : undefined;
			if (upstream) routed.id = upstream;
			const key = server?.apiKey?.trim();
			return compatStreamSimple(routed, context, { ...options, apiKey: key || "local" });
		},
	};
}

function registerLlamaProvider(pi: ExtensionAPI): void {
	piApi = pi;
	try {
		pi.unregisterProvider(PROVIDER_ID);
	} catch {
		// Not registered yet.
	}

	pi.registerProvider(PROVIDER_ID, llamaProviderConfig());
}

// =============================================================================
// Speed tracker setup
// =============================================================================

let speedTracker: ReturnType<typeof createSpeedTracker> | undefined;
let registered = false;

function setupSpeedTracker(pi: ExtensionAPI): void {
		const deps: SpeedDeps = {
			isActive: () => registered,
			hasUI: (ctx): ctx is ExtensionContext =>
				!!ctx && ctx.hasUI && typeof ctx.ui?.setStatus === "function",
			isOurs: (ctx) => {
				if (!ctx?.model) return false;
				return ctx.model.provider === PROVIDER_ID;
			},
			enabled: () => true,
		};
	speedTracker = createSpeedTracker(deps);
	registered = true;

	// Subscribe to Pi events
	pi.on("message_start", (_e, ctx) => {
		speedTracker?.onRequest(ctx);
	});

	pi.on("message_update", (e: MessageUpdateEvent, ctx) => {
		speedTracker?.onToken(ctx, e.assistantMessageEvent);
	});

	pi.on("message_end", (e: MessageEndEvent, ctx) => {
		speedTracker?.onMessageEnd(ctx, e.message as { role?: string; usage?: { input?: number } });
	});

	pi.on("turn_end", (_e: TurnEndEvent, ctx) => {
		speedTracker?.onTurnEnd(ctx);
	});

	pi.on("model_select", (_e: ModelSelectEvent, ctx) => {
		speedTracker?.start(ctx);
	});

	pi.on("session_start", (_e: SessionStartEvent, ctx) => {
		registered = true;
		speedTracker?.start(ctx);
	});

	pi.on("session_shutdown", (_e: SessionShutdownEvent, ctx) => {
		registered = false;
		speedTracker?.stop(ctx);
	});
}

// =============================================================================
// Config subcommand handlers
// =============================================================================

interface Ui {
	notify: (message: string, type?: "info" | "warning" | "error") => void;
}

/** What a config subcommand needs to report changes and re-sync the catalog. */
interface ConfigScope {
	ui: Ui;
	/** Model selected in this session, when it belongs to our provider. */
	currentModelId?: string;
}

/** Build a ConfigScope from an extension context. */
function scopeFromCtx(ctx: ExtensionContext): ConfigScope {
	return {
		ui: ctx.ui,
		currentModelId: ctx.model?.provider === PROVIDER_ID ? ctx.model.id : undefined,
	};
}

const SUBCOMMANDS_LIST = `
  list                                      List all servers
  add <name> <host> <port> [http|https] [apiKey]     Add a server
  edit <name> <host> <port> [http|https] [apiKey]    Edit a server
  remove <name>                             Remove a server
  enable <name>                             Enable a server
  disable <name>                            Disable a server
  refresh                                   Refresh the model list
  set-ctx <name> <ctx>                      Set context window override (0 = default)
  clear-ctx <name>                          Clear context window override
  dedup <on|off|status>                     One merged /model row per model, or one row per server`;

const USAGE = `Llama Chooser

Usage:
  /llama-chooser config             Open the interactive server menu
  /llama-chooser list [server]      List models from a server (or all enabled)

Config subcommands:${SUBCOMMANDS_LIST}`;

const CONFIG_USAGE = `Llama Chooser — config

Run /llama-chooser config with no arguments to open the interactive menu.

CLI subcommands:${SUBCOMMANDS_LIST}`;

async function configList(ui: Ui): Promise<void> {
	const servers = loadServers().filter((s) => s.enabled);
	if (servers.length === 0) {
		ui.notify("No enabled servers configured. Use /llama-chooser config add to add one.", "info");
		return;
	}
	const reachable = await Promise.all(servers.map((s) => pingServer(s)));
	const lines = servers.map((s, i) => {
		const bullet = reachable[i] ? "🟢" : "🔴";
		return `  ${bullet} ${s.name}: ${getInferenceUrl(s)}`;
	});
	ui.notify(`Configured servers:\n${lines.join("\n")}`, "info");
}

function configAdd(rest: string[], scope: ConfigScope): void {
	const ui = scope.ui;
	if (rest.length < 3) {
		ui.notify("Usage: /llama-chooser config add <name> <host> <port> [http|https] [apiKey]", "info");
		return;
	}
	const [rawName, host, port, rawProtocol, apiKey] = rest;
	const name = rawName.trim();
	if (findServer(name)) {
		ui.notify(`Server "${name}" already exists. Use /llama-chooser config edit to modify it.`, "error");
		return;
	}
	const protocol = rawProtocol || "http";
	const result = validateServerArgs(name, host, port, protocol, apiKey);
	if (result.error || !result.server) {
		ui.notify(result.error ?? "Invalid arguments.", "error");
		return;
	}
	const servers = loadServers();
	servers.push({ name, ...result.server, enabled: true });
	saveServers(servers);
	afterConfigChange({ ...scope, live: true });
	ui.notify(`Added server "${name}" at ${getInferenceUrl(result.server)}`, "info");
}

function configEdit(rest: string[], scope: ConfigScope): void {
	const ui = scope.ui;
	if (rest.length < 3) {
		ui.notify("Usage: /llama-chooser config edit <name> <host> <port> [http|https] [apiKey]", "info");
		return;
	}
	const [name, host, port, rawProtocol, apiKey] = rest;
	const existing = findServer(name);
	const protocol = rawProtocol || existing?.protocol || "http";
	const result = validateServerArgs(name, host, port, protocol, apiKey);
	if (result.error || !result.server) {
		ui.notify(result.error ?? "Invalid arguments.", "error");
		return;
	}
	const server = result.server;
	if (existing) {
		invalidateServerCaches(existing);
	}
	const error = mutateServer(name, (s) => {
		s.host = server.host;
		s.port = server.port;
		s.protocol = server.protocol;
		s.apiKey = server.apiKey;
	});
	if (error) {
		ui.notify(error, "error");
		return;
	}
	// The endpoint may have moved: forget its cached models before refreshing.
	invalidateServerCaches(server);
	afterConfigChange({ ...scope, live: true });
	ui.notify(`Updated server "${name}" to ${getInferenceUrl(server)}`, "info");
}

function configRemove(rest: string[], scope: ConfigScope): void {
	const ui = scope.ui;
	if (rest.length < 1) {
		ui.notify("Usage: /llama-chooser config remove <name>", "info");
		return;
	}
	const name = rest[0];
	if (!removeServer(name)) {
		ui.notify(`Server "${name}" not found.`, "error");
		return;
	}
	afterConfigChange(scope);
	ui.notify(`Removed server "${name}"`, "info");
}

function configToggleEnabled(rest: string[], scope: ConfigScope, enabled: boolean): void {
	const ui = scope.ui;
	if (rest.length < 1) {
		ui.notify(`Usage: /llama-chooser config ${enabled ? "enable" : "disable"} <name>`, "info");
		return;
	}
	const error = mutateServer(rest[0], (s) => {
		s.enabled = enabled;
	});
	if (error) {
		ui.notify(error, "error");
		return;
	}
	// Enabling needs a live fetch; disabling only prunes the published catalog.
	afterConfigChange({ ...scope, live: enabled });
	ui.notify(`${enabled ? "Enabled" : "Disabled"} server "${rest[0]}"`, "info");
}

function configEnable(rest: string[], scope: ConfigScope): void {
	configToggleEnabled(rest, scope, true);
}

function configDisable(rest: string[], scope: ConfigScope): void {
	configToggleEnabled(rest, scope, false);
}

async function configRefresh(scope: ConfigScope): Promise<void> {
	const ui = scope.ui;
	const enabled = loadServers().filter((s) => s.enabled);
	if (enabled.length === 0) {
		ui.notify("No enabled servers to refresh.", "info");
		return;
	}
	ui.notify(`Refreshing models from ${enabled.length} server(s)...`, "info");

	// Parallel fetch: ping + fetch all servers simultaneously
	const results = await Promise.all(
		enabled.map(async (server) => {
			try {
				const models = await fetchModels(server, undefined, true);
				const names = models.map((m) => m.name ?? m.id).join(", ");
				return `  🟢 ${server.name}: ${models.length} model(s) — ${names}`;
			} catch (error) {
				return `  🔴 ${server.name}: ${errorMessage(error)}`;
			}
		}),
	);
	// Publish the freshly fetched models so /model shows them right away.
	afterConfigChange(scope);
	ui.notify(`Model refresh complete:\n${results.join("\n")}\nModels are available in /model.`, "info");
}

// =============================================================================
// Interactive menu
// =============================================================================

const ADD_SERVER_OPTION = "+ Add a server";
const MODEL_ROWS_OPTION = "Model rows in /model";
const ROWS_PER_SERVER_OPTION = "One row per server — pick the machine";
const ROWS_MERGED_OPTION = "One merged row per model — first online server";
const EDIT_OPTION = "Edit values";
const ENABLE_OPTION = "Enable";
const DISABLE_OPTION = "Disable";
const REFRESH_OPTION = "Refresh models";
const REMOVE_OPTION = "Remove server";
const BACK_OPTION = "< Back to server list";

export function serverLabel(server: LlamaServer, online?: boolean): string {
	if (!server.enabled) {
		return `⚪ ✗ ${server.name}  (${server.host}:${server.port})`;
	}
	const bullet = online ? "🟢" : "🔴";
	return `${bullet} ✓ ${server.name}  (${server.host}:${server.port})`;
}

async function showServerMenu(ctx: ExtensionCommandContext): Promise<void> {
	for (;;) {
		const servers = loadServers();
		const labels = await Promise.all(
			servers.map(async (s) => {
				if (!s.enabled) return serverLabel(s);
				const online = await pingServer(s);
				return serverLabel(s, online);
			}),
		);
		const options = [ADD_SERVER_OPTION, MODEL_ROWS_OPTION, ...labels];
		const labelToServer = new Map(labels.map((label, i) => [label, servers[i]]));
		const choice = await ctx.ui.select("Llama Chooser — servers", options);
		if (choice === undefined) return;
		if (choice === ADD_SERVER_OPTION) {
			await addServerWizard(ctx);
			continue;
		}
		if (choice === MODEL_ROWS_OPTION) {
			await toggleDedupMode(ctx);
			continue;
		}
		const server = labelToServer.get(choice);
		if (server) await showServerDetail(ctx, server);
	}
}

/**
 * Choose how models appear in /model: one row per server (so the serving
 * machine is selectable) or one merged row per identical model that routes to
 * the first online server.
 */
async function toggleDedupMode(ctx: ExtensionCommandContext): Promise<void> {
	const choice = await ctx.ui.select(
		`Model rows in /model — current: ${dedupModelsEnabled() ? "merged" : "one per server"}`,
		[ROWS_PER_SERVER_OPTION, ROWS_MERGED_OPTION],
	);
	if (choice === undefined) return;
	applyDedupMode(choice === ROWS_MERGED_OPTION, scopeFromCtx(ctx));
}

async function addServerWizard(ctx: ExtensionCommandContext): Promise<void> {
	const name = await promptServerName(ctx);
	if (name === undefined) return;
	const host = await promptServerHost(ctx);
	if (host === undefined) return;
	const port = await promptServerPort(ctx);
	if (port === undefined) return;
	const protocol = await promptServerProtocol(ctx);
	if (protocol === undefined) return;
	const apiKey = await promptServerApiKey(ctx);
	if (apiKey === undefined) {
		// User cancelled the wizard entirely.
		return;
	}

	// Final gate: validate the complete server before persisting.
	const finalCheck = validateServerArgs(name, host, String(port), protocol, apiKey);
	if (finalCheck.error || !finalCheck.server) {
		ctx.ui.notify(`Validation error: ${finalCheck.error ?? "Invalid arguments."}`, "error");
		return;
	}
	const endpoint = finalCheck.server;

	const servers = loadServers();
	servers.push({ name, ...endpoint, enabled: true });
	saveServers(servers);
	afterConfigChange({ ...scopeFromCtx(ctx), live: true });
	ctx.ui.notify(`Added server "${name}" at ${getInferenceUrl(endpoint)}`, "info");
}

async function promptServerName(ctx: ExtensionCommandContext): Promise<string | undefined> {
	for (;;) {
		const raw = await ctx.ui.input("Server name (e.g. aginies.example.net)");
		if (raw === undefined) return undefined;
		const name = raw.trim();
		const error = validateName(name);
		if (error) {
			ctx.ui.notify(error, "error");
			continue;
		}
		if (findServer(name)) {
			ctx.ui.notify(`Server "${name}" already exists.`, "error");
			continue;
		}
		return name;
	}
}

async function promptServerHost(ctx: ExtensionCommandContext): Promise<string | undefined> {
	for (;;) {
		const raw = await ctx.ui.input("Host — IP address or hostname (e.g. 192.168.1.50 or myserver.local)");
		if (raw === undefined) return undefined;
		const error = validateHost(raw);
		if (error) {
			ctx.ui.notify(error, "error");
			continue;
		}
		return raw.trim();
	}
}

async function promptServerPort(ctx: ExtensionCommandContext): Promise<number | undefined> {
	for (;;) {
		const raw = await ctx.ui.input("Port (1-65535, e.g. 8080)");
		if (raw === undefined) return undefined;
		const result = validatePort(raw);
		if (result.error || result.port === undefined) {
			ctx.ui.notify(result.error ?? "Invalid port.", "error");
			continue;
		}
		return result.port;
	}
}

async function promptServerProtocol(ctx: ExtensionCommandContext): Promise<"http" | "https" | undefined> {
	const choice = await ctx.ui.select("Protocol", ["http", "https"]);
	return choice as "http" | "https" | undefined;
}

async function promptServerApiKey(ctx: ExtensionCommandContext): Promise<string | undefined> {
	const raw = await ctx.ui.input("API key (optional — Enter to skip)");
	if (raw === undefined) return undefined;
	return raw.trim() || "";
}

async function showServerDetail(ctx: ExtensionCommandContext, server: LlamaServer): Promise<void> {
	let running = true;
	while (running) {
		const info = [
			`Name:     ${server.name}`,
			`Status:   ${server.enabled ? "enabled" : "disabled"}`,
			`Host:     ${server.host}`,
			`Port:     ${server.port}`,
			`Protocol: ${server.protocol}`,
			`API key:  ${server.apiKey ? "set" : "none"}`,
			`URL:      ${getInferenceUrl(server)}`,
			`Ctx size: ${server.contextOverride ? formatCtxSize(server.contextOverride) : "default"}`,
		].join("\n");
		const options = [
			EDIT_OPTION,
			server.enabled ? DISABLE_OPTION : ENABLE_OPTION,
			REFRESH_OPTION,
			REMOVE_OPTION,
			BACK_OPTION,
		];
		const choice = await ctx.ui.select(`Server: ${server.name}\n\n${info}`, options);
		if (choice === undefined || choice === BACK_OPTION) return;

		if (choice === EDIT_OPTION) {
			await editServerWizard(ctx, server);
			// editServerWizard mutates in place; re-read for consistency.
			const updated = findServer(server.name);
			if (!updated) return;
			server = updated;
			continue;
		}
		if (choice === (server.enabled ? DISABLE_OPTION : ENABLE_OPTION)) {
			const targetEnabled = !server.enabled;
			mutateServer(server.name, (s) => {
				s.enabled = targetEnabled;
			});
			const updated = findServer(server.name);
			if (updated) server = updated;
			else server.enabled = targetEnabled;
			// Reflect the change in /model right away; enabling needs a live fetch.
			afterConfigChange({ ...scopeFromCtx(ctx), live: server.enabled });
			ctx.ui.notify(`${server.enabled ? "Enabled" : "Disabled"} server "${server.name}".`, "info");
			continue;
		}
		if (choice === REFRESH_OPTION) {
			await refreshOneServer(ctx, server);
			continue;
		}
		if (choice === REMOVE_OPTION) {
			const ok = await ctx.ui.confirm("Remove server", `Remove "${server.name}"?`);
			if (ok) {
				removeServer(server.name);
				afterConfigChange(scopeFromCtx(ctx));
				ctx.ui.notify(`Removed server "${server.name}"`, "info");
				return;
			}
			continue;
		}
	}
}

async function editServerWizard(ctx: ExtensionCommandContext, server: LlamaServer): Promise<void> {
	const host = await promptEditHost(ctx, server);
	if (host === undefined) return;
	const port = await promptEditPort(ctx, server);
	if (port === undefined) return;
	const protocol = await promptEditProtocol(ctx, server);
	if (protocol === undefined) return;
	const apiKey = await promptEditApiKey(ctx, server);
	if (apiKey === undefined) {
		// User cancelled the wizard entirely.
		return;
	}

	// Final gate: validate the complete server before persisting.
	const finalCheck = validateServerArgs(server.name, host, String(port), protocol, apiKey);
	if (finalCheck.error || !finalCheck.server) {
		ctx.ui.notify(`Validation error: ${finalCheck.error ?? "Invalid arguments."}`, "error");
		return;
	}
	const endpoint = finalCheck.server;

	const error = mutateServer(server.name, (s) => {
		s.host = endpoint.host;
		s.port = endpoint.port;
		s.protocol = endpoint.protocol;
		s.apiKey = endpoint.apiKey;
	});
	if (error) {
		ctx.ui.notify(error, "error");
		return;
	}
	// The endpoint may have moved: forget cached models for both old and new endpoints.
	invalidateServerCaches(server);
	invalidateServerCaches(endpoint);
	afterConfigChange({ ...scopeFromCtx(ctx), live: true });
	ctx.ui.notify(`Updated server "${server.name}" to ${getInferenceUrl(endpoint)}`, "info");
}

async function promptEditHost(ctx: ExtensionCommandContext, server: LlamaServer): Promise<string | undefined> {
	for (;;) {
		const raw = await ctx.ui.input(`Host — current: ${server.host} (Enter to keep; IP or hostname)`);
		if (raw === undefined) return undefined;
		if (raw.trim() === "") return server.host;
		const error = validateHost(raw);
		if (error) {
			ctx.ui.notify(error, "error");
			continue;
		}
		return raw.trim();
	}
}

async function promptEditPort(ctx: ExtensionCommandContext, server: LlamaServer): Promise<number | undefined> {
	for (;;) {
		const raw = await ctx.ui.input(`Port — current: ${server.port} (Enter to keep)`);
		if (raw === undefined) return undefined;
		if (raw.trim() === "") return server.port;
		const result = validatePort(raw);
		if (result.error || result.port === undefined) {
			ctx.ui.notify(result.error ?? "Invalid port.", "error");
			continue;
		}
		return result.port;
	}
}

async function promptEditProtocol(
	ctx: ExtensionCommandContext,
	server: LlamaServer,
): Promise<"http" | "https" | undefined> {
	const choice = await ctx.ui.select(`Protocol — current: ${server.protocol}`, [
		server.protocol,
		server.protocol === "http" ? "https" : "http",
	]);
	return choice as "http" | "https" | undefined;
}

async function promptEditApiKey(ctx: ExtensionCommandContext, server: LlamaServer): Promise<string | undefined> {
	const raw = await ctx.ui.input(
		`API key — current: ${server.apiKey ? "set" : "none"} (Enter to keep, '-' to clear)`,
	);
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (trimmed === "-" || trimmed.toLowerCase() === "none") return "";
	return trimmed !== "" ? trimmed : server.apiKey;
}

async function refreshOneServer(ctx: ExtensionCommandContext, server: LlamaServer): Promise<void> {
	try {
		const models = await fetchModels(server, undefined, true);
		// Publish the freshly fetched models so /model shows them right away.
		afterConfigChange(scopeFromCtx(ctx));
		ctx.ui.notify(`${server.name}: ${models.length} model(s) available.`, "info");
	} catch (error) {
		ctx.ui.notify(`Could not reach ${server.name}: ${errorMessage(error)}`, "error");
	}
}

function configSetContextOverride(rest: string[], scope: ConfigScope): void {
	const ui = scope.ui;
	if (rest.length < 2) {
		ui.notify("Usage: /llama-chooser config set-ctx <name> <ctx>", "info");
		return;
	}
	const [name, ctxStr] = rest;
	const ctx = Number(ctxStr);
	if (!Number.isInteger(ctx) || ctx < 0) {
		ui.notify("Context window must be a non-negative integer.", "error");
		return;
	}
	const error = mutateServer(name, (s) => {
		s.contextOverride = ctx > 0 ? ctx : undefined;
	});
	if (error) {
		ui.notify(error, "error");
		return;
	}
	afterConfigChange(scope);
	ui.notify(ctx > 0
		? `Set context window for "${name}" to ${formatCtxSize(ctx)}.`
		: `Cleared context window override for "${name}".`,
		"info",
	);
}

function configClearContextOverride(rest: string[], scope: ConfigScope): void {
	const ui = scope.ui;
	if (rest.length < 1) {
		ui.notify("Usage: /llama-chooser config clear-ctx <name>", "info");
		return;
	}
	const error = mutateServer(rest[0], (s) => {
		s.contextOverride = undefined;
	});
	if (error) {
		ui.notify(error, "error");
		return;
	}
	afterConfigChange(scope);
	ui.notify(`Cleared context window override for "${rest[0]}".`, "info");
}

/** Human-readable name of a catalog mode, shared by the CLI and the menu. */
function dedupModeLabel(dedup: boolean): string {
	return dedup
		? "merged — identical models share one /model row and route to the first online server"
		: "per server — every server gets its own /model row, so the machine is selectable";
}

/** Switch catalog mode, republish /model, and tell the user what changed. */
function applyDedupMode(dedup: boolean, scope: ConfigScope): void {
	const ui = scope.ui;
	if (dedupModelsEnabled() === dedup) {
		ui.notify(`Model rows are already ${dedupModeLabel(dedup)}.`, "info");
		return;
	}
	saveSettings({ ...readSettings(SETTINGS_PATH), dedupModels: dedup });
	// Rebuild ids for the new mode; a live refresh keeps servers we have no cache for.
	afterConfigChange({ ...scope, live: true });
	ui.notify(`Model rows are now ${dedupModeLabel(dedup)}.`, "info");
}

function configDedup(rest: string[], scope: ConfigScope): void {
	const ui = scope.ui;
	const arg = (rest[0] ?? "").toLowerCase();
	switch (arg) {
		case "":
		case "status":
			ui.notify(`Model rows: ${dedupModeLabel(dedupModelsEnabled())}.`, "info");
			return;
		case "on":
		case "true":
			applyDedupMode(true, scope);
			return;
		case "off":
		case "false":
			applyDedupMode(false, scope);
			return;
		default:
			ui.notify("Usage: /llama-chooser config dedup <on|off|status>", "info");
			return;
	}
}

// =============================================================================
// Command handlers
// =============================================================================

async function handleConfigCli(rest: string[], scope: ConfigScope): Promise<void> {
	const ui = scope.ui;
	const subcommand = (rest[0] ?? "").toLowerCase();
	const args = rest.slice(1);
	switch (subcommand) {
		case "list":
			await configList(ui);
			return;
		case "add":
			configAdd(args, scope);
			return;
		case "edit":
			configEdit(args, scope);
			return;
		case "remove":
			configRemove(args, scope);
			return;
		case "enable":
			configEnable(args, scope);
			return;
		case "disable":
			configDisable(args, scope);
			return;
		case "refresh":
			await configRefresh(scope);
			return;
		case "set-ctx":
			configSetContextOverride(args, scope);
			return;
		case "clear-ctx":
			configClearContextOverride(args, scope);
			return;
		case "dedup":
			configDedup(args, scope);
			return;
		default:
			ui.notify(CONFIG_USAGE, "info");
			return;
	}
}

async function handleList(rest: string[], ui: Ui): Promise<void> {
	const serverName = (rest[0] ?? "").trim();
	const enabled = loadServers().filter((s) => s.enabled);
	if (enabled.length === 0) {
		ui.notify("No enabled servers configured. Use /llama-chooser config to add one.", "info");
		return;
	}
	const targets = serverName ? enabled.filter((s) => s.name === serverName) : enabled;
	if (targets.length === 0) {
		ui.notify(`Server "${serverName}" not found or disabled.`, "error");
		return;
	}
	// Parallel fetch across all target servers
	const results = await Promise.all(
		targets.map(async (server) => {
			try {
				const models = await fetchModels(server);
				if (models.length === 0) {
					return `  ${server.name}: No models found.`;
				}
				const lines = models.map((m) => {
					const cols: string[] = [];
					const baseName = basename(m.id);
					// meta.ftype from llama.cpp, or extract from model ID as fallback (Gufo).
					const quant = m.meta?.ftype ?? extractQuant(m.id);
					// Gufo: context_length at top level; llama.cpp: n_ctx in meta.
					const ctx = m.context_length ?? m.meta?.n_ctx;
					const size = m.meta?.size;

					cols.push(baseName);
					if (quant) cols.push(quant);
					if (ctx) cols.push(`${formatCtxSize(ctx)} ctx`);
					if (size) cols.push(formatFileSize(size));
					if (m.owned_by) cols.push(`[${m.owned_by}]`);
					return `    ${cols.join(" | ")}`;
				});
				return `Models on ${server.name} (${models.length}):\n${lines.join("\n")}`;
			} catch (error) {
				return `  ${server.name}: Failed to fetch models — ${errorMessage(error)}`;
			}
		}),
	);
	ui.notify(results.join("\n\n"), "info");
}

// =============================================================================
// Extension entry point
// =============================================================================

export default function (pi: ExtensionAPI) {
	// Register the provider.
	registerLlamaProvider(pi);

	// Re-register on reload.
	pi.on("session_start", (event: SessionStartEvent) => {
		if (event.reason === "reload") registerLlamaProvider(pi);
	});

	// Setup speed tracker.
	setupSpeedTracker(pi);

	// ---------------------------------------------------------- /llama-chooser
	pi.registerCommand("llama-chooser", {
		description: "Manage remote llama.cpp servers and their models (config, list)",
		getArgumentCompletions: (prefix) => {
			const configSubcommands = [
				"list",
				"add",
				"edit",
				"remove",
				"enable",
				"disable",
				"refresh",
				"set-ctx",
				"clear-ctx",
				"dedup",
			];
			if (prefix.startsWith("config ")) {
				const rest = prefix.slice("config ".length);
				if (!rest.includes(" ")) {
					const matched = configSubcommands.filter((sub) => sub.startsWith(rest));
					return matched.length > 0
						? matched.map((sub) => ({ value: `config ${sub}`, label: `config ${sub}` }))
						: null;
				}
				const parts = rest.split(/\s+/);
				const sub = parts[0]?.toLowerCase();
				if (sub === "dedup") {
					const modePrefix = parts[1] ?? "";
					const matched = ["on", "off", "status"].filter((m) => m.startsWith(modePrefix));
					return matched.length > 0
						? matched.map((m) => ({ value: `config dedup ${m}`, label: m }))
						: null;
				}
				const serverPrefix = parts[1] ?? "";
				if (["edit", "remove", "enable", "disable", "set-ctx", "clear-ctx"].includes(sub)) {
					const serverNames = loadServers().map((s) => s.name);
					const matched = serverNames.filter((n) => n.startsWith(serverPrefix));
					return matched.length > 0
						? matched.map((n) => ({ value: `config ${sub} ${n}`, label: n }))
						: null;
				}
				return null;
			}
			if (prefix.startsWith("list ")) {
				const serverPrefix = prefix.slice("list ".length).trim();
				const serverNames = loadServers().map((s) => s.name);
				const matched = serverNames.filter((n) => n.startsWith(serverPrefix));
				return matched.length > 0
					? matched.map((n) => ({ value: `list ${n}`, label: n }))
					: null;
			}
			const subcommands = ["config", "list"];
			const filtered = subcommands.filter((s) => s.startsWith(prefix));
			return filtered.length > 0 ? filtered.map((s) => ({ value: s, label: s })) : null;
		},
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const subcommand = (parts[0] ?? "").toLowerCase();
			const rest = parts.slice(1);
			const ui = ctx.ui;

			switch (subcommand) {
				case "config":
					if (rest.length === 0) {
						await showServerMenu(ctx);
						return;
					}
					await handleConfigCli(rest, scopeFromCtx(ctx));
					return;
				case "list":
					await handleList(rest, ui);
					return;
				default:
					ui.notify(USAGE, "info");
					return;
			}
		},
	});
}
