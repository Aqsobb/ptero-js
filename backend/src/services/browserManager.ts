import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/index';
import { db } from '../database/connection';

export const DEFAULT_GITHUB_REPO = 'JishnuTheGamer/ptero-js';
export const DEFAULT_GITHUB_BRANCH = 'main';

export const ALLOWED_OVERLAY_FILES = new Set(['manifest.json', 'client.css', 'client.js', 'admin.css']);
export const ALLOWED_ASSET_EXTENSIONS = new Set([
    '.js',
    '.css',
    '.json',
    '.woff',
    '.woff2',
    '.ttf',
    '.eot',
    '.svg',
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.webp',
    '.ico',
]);
const MAX_ASSET_BYTES = 5 * 1024 * 1024; // 5 MB per compiled frontend chunk
const CATALOG_CACHE_TTL_MS = 2 * 60 * 1000;

export type BrowserItemType = 'theme' | 'extension';
export type ThemeMode = 'frontend-bundle' | 'overlay';

export interface CatalogEntryPoints {
    assetsManifest?: string;
    clientCss?: string;
    clientJs?: string;
    adminCss?: string;
}

export interface CatalogItem {
    id: string;
    type: BrowserItemType;
    mode: ThemeMode;
    name: string;
    version: string;
    author: string;
    license?: string;
    summary: string;
    description: string;
    upstreamUrl?: string;
    compatibleVersion?: string;
    palette?: {
        canvas?: string;
        sidebar?: string;
        surface?: string;
        accent?: string;
    };
    basePath: string;
    files: string[];
    entry: CatalogEntryPoints;
}

export interface InstalledItemRecord {
    id: string;
    type: BrowserItemType;
    mode: ThemeMode;
    name: string;
    version: string;
    author: string;
    source: 'github' | 'bundled';
    installedAt: string;
    entry: CatalogEntryPoints;
}

export interface CatalogSnapshot {
    repository: string;
    branch: string;
    catalogUrl: string;
    source: 'github' | 'bundled';
    githubReachable: boolean;
    notice: string | null;
    fetchedAt: string;
    items: CatalogItem[];
}

export interface ActiveThemeAssets {
    id: string;
    name: string;
    version: string;
    mode: ThemeMode;
    mainBundleSrc: string | null;
    assetsDir: string | null;
    clientCssUrl: string | null;
    clientJsUrl: string | null;
    adminCssUrl: string | null;
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._-]{1,64}(?:\/[A-Za-z0-9._-]{1,64})*$/;
const ITEM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,40}$/;

export function isValidGitHubRepo(repo: string): boolean {
    return REPO_PATTERN.test(repo.trim());
}

export function isValidGitHubBranch(branch: string): boolean {
    const trimmed = branch.trim();
    return BRANCH_PATTERN.test(trimmed) && !trimmed.includes('..');
}

export function isValidItemId(id: string): boolean {
    return ITEM_ID_PATTERN.test(id);
}

export function isValidAssetFile(relativeFile: string): boolean {
    const clean = relativeFile.trim().replace(/^\/+/, '');
    if (!clean || clean.includes('..') || clean.includes('\\') || !/^[A-Za-z0-9._/-]+$/.test(clean)) {
        return false;
    }
    if (ALLOWED_OVERLAY_FILES.has(clean)) {
        return true;
    }
    if (clean.startsWith('assets/')) {
        const ext = path.extname(clean).toLowerCase();
        return ALLOWED_ASSET_EXTENSIONS.has(ext);
    }
    return false;
}

export function isValidBasePath(basePath: string): boolean {
    const clean = basePath.replace(/^\/+|\/+$/g, '');
    if (!clean || clean.includes('..') || clean.includes('\\')) return false;
    return /^(themes|extensions)\/[a-z0-9][a-z0-9_-]{1,40}$/.test(clean);
}

export function buildGitHubRawUrl(repo: string, branch: string, relativePath: string): string {
    if (!isValidGitHubRepo(repo)) {
        throw new Error('Invalid GitHub repository format. Expected "owner/repo".');
    }
    if (!isValidGitHubBranch(branch)) {
        throw new Error('Invalid GitHub branch name.');
    }
    const cleanRel = relativePath.replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..') || cleanRel.includes('\\') || !/^[A-Za-z0-9._/-]+$/.test(cleanRel)) {
        throw new Error('Invalid relative repository asset path.');
    }
    return `https://raw.githubusercontent.com/${repo.trim()}/${branch.trim()}/${cleanRel}`;
}

export function getMimeTypeForAsset(filename: string): string {
    const ext = path.extname(filename).toLowerCase();
    switch (ext) {
        case '.js':
            return 'application/javascript; charset=utf-8';
        case '.css':
            return 'text/css; charset=utf-8';
        case '.json':
            return 'application/json; charset=utf-8';
        case '.woff2':
            return 'font/woff2';
        case '.woff':
            return 'font/woff';
        case '.ttf':
            return 'font/ttf';
        case '.eot':
            return 'application/vnd.ms-fontobject';
        case '.svg':
            return 'image/svg+xml';
        case '.png':
            return 'image/png';
        case '.jpg':
        case '.jpeg':
            return 'image/jpeg';
        case '.gif':
            return 'image/gif';
        case '.webp':
            return 'image/webp';
        case '.ico':
            return 'image/x-icon';
        default:
            return 'application/octet-stream';
    }
}

export function parseCatalogPayload(raw: unknown): CatalogItem[] {
    if (!raw || typeof raw !== 'object') {
        throw new Error('Catalog manifest is not a valid JSON object.');
    }
    const itemsRaw = (raw as { items?: unknown }).items;
    if (!Array.isArray(itemsRaw)) {
        throw new Error('Catalog manifest is missing an "items" array.');
    }

    const validated: CatalogItem[] = [];
    for (const candidate of itemsRaw) {
        if (!candidate || typeof candidate !== 'object') continue;
        const c = candidate as Record<string, unknown>;
        const id = String(c.id || '').trim().toLowerCase();
        const type = c.type === 'extension' ? 'extension' : c.type === 'theme' ? 'theme' : null;
        const mode: ThemeMode = c.mode === 'frontend-bundle' ? 'frontend-bundle' : 'overlay';
        const name = String(c.name || '').trim();
        const version = String(c.version || '').trim();
        const author = String(c.author || 'Unknown').trim();
        const summary = String(c.summary || '').trim();
        const description = String(c.description || summary).trim();
        const basePath = String(c.basePath || '').trim().replace(/^\/+|\/+$/g, '');
        const filesRaw = Array.isArray(c.files) ? c.files.map((f) => String(f || '').trim()) : [];
        const files = filesRaw.filter((f) => isValidAssetFile(f));

        if (!type || !isValidItemId(id) || !name || !version || !isValidBasePath(basePath) || files.length === 0) {
            continue;
        }

        const entryRaw = (c.entry && typeof c.entry === 'object' ? c.entry : {}) as Record<string, unknown>;
        const entry: CatalogEntryPoints = {};
        if (typeof entryRaw.assetsManifest === 'string' && isValidAssetFile(entryRaw.assetsManifest)) {
            entry.assetsManifest = entryRaw.assetsManifest;
        }
        if (typeof entryRaw.clientCss === 'string' && isValidAssetFile(entryRaw.clientCss)) {
            entry.clientCss = entryRaw.clientCss;
        }
        if (typeof entryRaw.clientJs === 'string' && isValidAssetFile(entryRaw.clientJs)) {
            entry.clientJs = entryRaw.clientJs;
        }
        if (typeof entryRaw.adminCss === 'string' && isValidAssetFile(entryRaw.adminCss)) {
            entry.adminCss = entryRaw.adminCss;
        }

        const upstreamRaw = typeof c.upstreamUrl === 'string' ? c.upstreamUrl.trim() : '';
        const upstreamUrl = /^https:\/\/[A-Za-z0-9.-]+(\/[^\s]*)?$/.test(upstreamRaw) ? upstreamRaw : undefined;

        const paletteRaw = (c.palette && typeof c.palette === 'object' ? c.palette : {}) as Record<string, unknown>;
        const safeHex = (v: unknown) =>
            typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim()) ? v.trim() : undefined;

        validated.push({
            id,
            type,
            mode,
            name: name.slice(0, 80),
            version: version.slice(0, 40),
            author: author.slice(0, 80),
            license: typeof c.license === 'string' ? c.license.trim().slice(0, 32) : undefined,
            summary: summary.slice(0, 240),
            description: description.slice(0, 1200),
            upstreamUrl,
            compatibleVersion:
                typeof c.compatibleVersion === 'string' ? c.compatibleVersion.trim().slice(0, 32) : undefined,
            palette: {
                canvas: safeHex(paletteRaw.canvas),
                sidebar: safeHex(paletteRaw.sidebar),
                surface: safeHex(paletteRaw.surface),
                accent: safeHex(paletteRaw.accent),
            },
            basePath,
            files,
            entry,
        });
    }

    return validated;
}

async function upsertSetting(key: string, value: string): Promise<void> {
    const existing = await db.queryOne<{ id: number }>('SELECT id FROM settings WHERE `key` = ?', [key]);
    if (existing) {
        await db.execute('UPDATE settings SET value = ? WHERE `key` = ?', [value, key]);
    } else {
        await db.execute('INSERT INTO settings (`key`, value) VALUES (?, ?)', [key, value]);
    }
}

async function getSetting(key: string): Promise<string | null> {
    const row = await db.queryOne<{ value: string }>('SELECT value FROM settings WHERE `key` = ?', [key]);
    return row ? String(row.value) : null;
}

async function fetchBufferWithTimeout(
    url: string,
    timeoutMs = 15_000
): Promise<{ ok: boolean; status: number; buffer: Buffer }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: {
                Accept: '*/*',
                'User-Agent': 'ptero-js-browser/1.15.2',
            },
        });
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > MAX_ASSET_BYTES) {
            throw new Error(`Remote file exceeds maximum allowed size (${MAX_ASSET_BYTES} bytes).`);
        }
        return { ok: res.ok, status: res.status, buffer: buf };
    } finally {
        clearTimeout(timer);
    }
}

export class BrowserManager {
    private readonly installedRoot: string;
    private readonly bundledRoot: string;
    private catalogCache: { at: number; key: string; snapshot: CatalogSnapshot } | null = null;
    private activeThemeCache: { at: number; assets: ActiveThemeAssets | null } | null = null;

    constructor(installedRoot?: string, bundledRoot?: string) {
        this.installedRoot = path.resolve(installedRoot || path.join(config.paths.storageDir, 'browser/installed'));
        this.bundledRoot = path.resolve(bundledRoot || config.rootDir);
        fs.mkdirSync(this.installedRoot, { recursive: true });
    }

    public invalidateCaches(): void {
        this.catalogCache = null;
        this.activeThemeCache = null;
    }

    public async getRepositoryConfig(): Promise<{ repository: string; branch: string }> {
        const [repoRaw, branchRaw] = await Promise.all([
            getSetting('settings:browser:github_repo'),
            getSetting('settings:browser:github_branch'),
        ]);
        const repository = repoRaw && isValidGitHubRepo(repoRaw) ? repoRaw.trim() : DEFAULT_GITHUB_REPO;
        const branch = branchRaw && isValidGitHubBranch(branchRaw) ? branchRaw.trim() : DEFAULT_GITHUB_BRANCH;
        return { repository, branch };
    }

    public async setRepositoryConfig(repository: string, branch: string): Promise<{ repository: string; branch: string }> {
        const cleanRepo = repository.trim();
        const cleanBranch = branch.trim() || DEFAULT_GITHUB_BRANCH;
        if (!isValidGitHubRepo(cleanRepo)) {
            throw new Error('Repository must be in "owner/repo" format (for example: JishnuTheGamer/ptero-js).');
        }
        if (!isValidGitHubBranch(cleanBranch)) {
            throw new Error('Branch name contains invalid characters.');
        }
        await Promise.all([
            upsertSetting('settings:browser:github_repo', cleanRepo),
            upsertSetting('settings:browser:github_branch', cleanBranch),
        ]);
        this.catalogCache = null;
        return { repository: cleanRepo, branch: cleanBranch };
    }

    public async getInstalledMap(): Promise<Record<string, InstalledItemRecord>> {
        const raw = await getSetting('settings:browser:installed_json');
        if (!raw) return {};
        try {
            const parsed = JSON.parse(raw) as Record<string, InstalledItemRecord>;
            if (!parsed || typeof parsed !== 'object') return {};
            const cleaned: Record<string, InstalledItemRecord> = {};
            for (const [id, rec] of Object.entries(parsed)) {
                if (!isValidItemId(id) || !rec || typeof rec !== 'object') continue;
                const dirPath = this.resolveItemDir(id);
                if (fs.existsSync(dirPath)) {
                    cleaned[id] = rec;
                }
            }
            return cleaned;
        } catch {
            return {};
        }
    }

    private async saveInstalledMap(map: Record<string, InstalledItemRecord>): Promise<void> {
        await upsertSetting('settings:browser:installed_json', JSON.stringify(map));
    }

    public async getActiveThemeId(): Promise<string> {
        const raw = await getSetting('settings:browser:active_theme');
        const id = String(raw || '').trim().toLowerCase();
        return isValidItemId(id) ? id : '';
    }

    public resolveItemDir(itemId: string): string {
        if (!isValidItemId(itemId)) {
            throw new Error('Invalid theme or extension identifier.');
        }
        const resolved = path.resolve(this.installedRoot, itemId);
        if (!resolved.startsWith(this.installedRoot + path.sep)) {
            throw new Error('Path traversal rejected.');
        }
        return resolved;
    }

    public resolveInstalledAssetPath(
        itemId: string,
        filename: string
    ): { filePath: string; contentType: string } | null {
        if (!isValidItemId(itemId) || !ALLOWED_OVERLAY_FILES.has(filename) || filename === 'manifest.json') {
            return null;
        }
        const itemDir = this.resolveItemDir(itemId);
        const filePath = path.resolve(itemDir, filename);
        if (!filePath.startsWith(itemDir + path.sep)) {
            return null;
        }
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
            return null;
        }
        return { filePath, contentType: getMimeTypeForAsset(filename) };
    }

    public resolveThemeBundleAsset(
        itemId: string,
        relativeUnderAssets: string
    ): { filePath: string; contentType: string } | null {
        const clean = relativeUnderAssets.replace(/^\/+/, '');
        if (!isValidItemId(itemId) || !isValidAssetFile(`assets/${clean}`)) {
            return null;
        }
        const assetsRoot = path.resolve(this.resolveItemDir(itemId), 'assets');
        const filePath = path.resolve(assetsRoot, clean);
        if (!filePath.startsWith(assetsRoot + path.sep)) {
            return null;
        }
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
            return null;
        }
        return { filePath, contentType: getMimeTypeForAsset(clean) };
    }

    public async resolveActiveThemePublicAsset(
        relativeUnderAssets: string
    ): Promise<{ filePath: string; contentType: string } | null> {
        const active = await this.getActiveThemeAssets();
        if (!active || !active.assetsDir) {
            return null;
        }
        return this.resolveThemeBundleAsset(active.id, relativeUnderAssets);
    }

    public async getActiveThemeAssets(): Promise<ActiveThemeAssets | null> {
        const now = Date.now();
        if (this.activeThemeCache && now - this.activeThemeCache.at < 15_000) {
            return this.activeThemeCache.assets;
        }

        const activeId = await this.getActiveThemeId();
        if (!activeId) {
            this.activeThemeCache = { at: now, assets: null };
            return null;
        }

        const installed = await this.getInstalledMap();
        const rec = installed[activeId];
        if (!rec || rec.type !== 'theme') {
            this.activeThemeCache = { at: now, assets: null };
            return null;
        }

        const ver = encodeURIComponent(rec.version || '1');
        const itemDir = this.resolveItemDir(activeId);
        let mainBundleSrc: string | null = null;
        let assetsDir: string | null = null;

        if (rec.entry.assetsManifest) {
            const manifestPath = path.resolve(itemDir, rec.entry.assetsManifest);
            if (manifestPath.startsWith(itemDir + path.sep) && fs.existsSync(manifestPath)) {
                try {
                    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
                    const rawMain = String(parsed?.['main.js']?.src || '').trim();
                    if (rawMain.startsWith('/assets/') && !rawMain.includes('..')) {
                        mainBundleSrc = `${rawMain}?theme=${encodeURIComponent(activeId)}&v=${ver}`;
                        assetsDir = path.resolve(itemDir, 'assets');
                    }
                } catch {
                    // ignore invalid manifest
                }
            }
        }

        const hasOverlay = (name?: string) => Boolean(name && this.resolveInstalledAssetPath(activeId, name));

        const assets: ActiveThemeAssets = {
            id: activeId,
            name: rec.name,
            version: rec.version,
            mode: rec.mode || (mainBundleSrc ? 'frontend-bundle' : 'overlay'),
            mainBundleSrc,
            assetsDir,
            clientCssUrl: hasOverlay(rec.entry.clientCss)
                ? `/theme-assets/${activeId}/${rec.entry.clientCss}?v=${ver}`
                : null,
            clientJsUrl: hasOverlay(rec.entry.clientJs)
                ? `/theme-assets/${activeId}/${rec.entry.clientJs}?v=${ver}`
                : null,
            adminCssUrl: hasOverlay(rec.entry.adminCss)
                ? `/theme-assets/${activeId}/${rec.entry.adminCss}?v=${ver}`
                : null,
        };
        this.activeThemeCache = { at: now, assets };
        return assets;
    }

    private readBundledCatalog(): CatalogItem[] {
        const localPath = path.resolve(this.bundledRoot, 'registry/catalog.json');
        if (!fs.existsSync(localPath)) return [];
        try {
            const parsed = JSON.parse(fs.readFileSync(localPath, 'utf8'));
            return parseCatalogPayload(parsed);
        } catch {
            return [];
        }
    }

    public async fetchCatalog(forceRefresh = false): Promise<CatalogSnapshot> {
        const { repository, branch } = await this.getRepositoryConfig();
        const cacheKey = `${repository}@${branch}`;
        const now = Date.now();

        if (!forceRefresh && this.catalogCache && this.catalogCache.key === cacheKey && now - this.catalogCache.at < CATALOG_CACHE_TTL_MS) {
            return this.catalogCache.snapshot;
        }

        const catalogUrl = buildGitHubRawUrl(repository, branch, 'registry/catalog.json');
        let snapshot: CatalogSnapshot | null = null;

        try {
            const resp = await fetchBufferWithTimeout(catalogUrl, 8_000);
            if (resp.ok) {
                const parsed = JSON.parse(resp.buffer.toString('utf8'));
                const items = parseCatalogPayload(parsed);
                snapshot = {
                    repository,
                    branch,
                    catalogUrl,
                    source: 'github',
                    githubReachable: true,
                    notice: null,
                    fetchedAt: new Date().toISOString(),
                    items,
                };
            }
        } catch {
            // Fall through to bundled registry fallback
        }

        if (!snapshot) {
            const bundledItems = this.readBundledCatalog();
            snapshot = {
                repository,
                branch,
                catalogUrl,
                source: 'bundled',
                githubReachable: false,
                notice: `GitHub registry (${repository}@${branch}) does not contain registry/catalog.json yet — showing bundled catalog ready to push to GitHub.`,
                fetchedAt: new Date().toISOString(),
                items: bundledItems,
            };
        }

        this.catalogCache = { at: now, key: cacheKey, snapshot };
        return snapshot;
    }

    private async fetchAssetBuffer(
        repo: string,
        branch: string,
        basePath: string,
        relativeFile: string,
        preferGitHub: boolean
    ): Promise<{ buffer: Buffer; source: 'github' | 'bundled' }> {
        if (!isValidBasePath(basePath) || !isValidAssetFile(relativeFile)) {
            throw new Error(`Invalid asset reference: ${basePath}/${relativeFile}`);
        }

        if (preferGitHub) {
            try {
                const url = buildGitHubRawUrl(repo, branch, `${basePath}/${relativeFile}`);
                const resp = await fetchBufferWithTimeout(url, 15_000);
                if (resp.ok) {
                    return { buffer: resp.buffer, source: 'github' };
                }
            } catch {
                // Fall back to local bundled asset if available
            }
        }

        const expectedRoot = path.resolve(this.bundledRoot, basePath);
        const localFile = path.resolve(expectedRoot, relativeFile);
        if (!localFile.startsWith(expectedRoot + path.sep) || !fs.existsSync(localFile)) {
            throw new Error(`Asset "${relativeFile}" could not be fetched from GitHub or local bundle.`);
        }
        const stat = fs.statSync(localFile);
        if (stat.size > MAX_ASSET_BYTES) {
            throw new Error(`Bundled asset "${relativeFile}" exceeds maximum allowed size.`);
        }
        return { buffer: fs.readFileSync(localFile), source: 'bundled' };
    }

    public async installItem(itemId: string): Promise<InstalledItemRecord> {
        if (!isValidItemId(itemId)) {
            throw new Error('Invalid theme or extension ID.');
        }

        const catalog = await this.fetchCatalog(true);
        const item = catalog.items.find((entry) => entry.id === itemId);
        if (!item) {
            throw new Error(`Item "${itemId}" was not found in the Browser catalog.`);
        }

        const targetDir = this.resolveItemDir(item.id);
        const stagingDir = path.resolve(this.installedRoot, `.tmp-${item.id}-${Date.now()}`);
        if (!stagingDir.startsWith(this.installedRoot + path.sep)) {
            throw new Error('Invalid staging directory.');
        }

        fs.mkdirSync(stagingDir, { recursive: true });
        let installSource: 'github' | 'bundled' = catalog.source;

        try {
            for (const relativeFile of item.files) {
                if (!isValidAssetFile(relativeFile)) continue;
                const fetched = await this.fetchAssetBuffer(
                    catalog.repository,
                    catalog.branch,
                    item.basePath,
                    relativeFile,
                    catalog.source === 'github'
                );
                if (fetched.source === 'bundled') {
                    installSource = 'bundled';
                }
                const destFile = path.resolve(stagingDir, relativeFile);
                if (!destFile.startsWith(stagingDir + path.sep)) {
                    throw new Error('Invalid destination path.');
                }
                fs.mkdirSync(path.dirname(destFile), { recursive: true });
                fs.writeFileSync(destFile, fetched.buffer);
            }

            if (fs.existsSync(targetDir)) {
                fs.rmSync(targetDir, { recursive: true, force: true });
            }
            fs.renameSync(stagingDir, targetDir);
        } catch (err) {
            fs.rmSync(stagingDir, { recursive: true, force: true });
            throw err;
        }

        const record: InstalledItemRecord = {
            id: item.id,
            type: item.type,
            mode: item.mode,
            name: item.name,
            version: item.version,
            author: item.author,
            source: installSource,
            installedAt: new Date().toISOString(),
            entry: item.entry,
        };

        const installed = await this.getInstalledMap();
        installed[item.id] = record;
        await this.saveInstalledMap(installed);
        this.activeThemeCache = null;

        return record;
    }

    public async activateTheme(itemId: string): Promise<InstalledItemRecord> {
        if (!isValidItemId(itemId)) {
            throw new Error('Invalid theme ID.');
        }
        const installed = await this.getInstalledMap();
        const record = installed[itemId];
        if (!record) {
            throw new Error(`Theme "${itemId}" is not installed yet.`);
        }
        if (record.type !== 'theme') {
            throw new Error(`"${record.name}" is an extension and cannot be activated as a theme.`);
        }
        await upsertSetting('settings:browser:active_theme', itemId);
        this.activeThemeCache = null;
        return record;
    }

    public async deactivateTheme(): Promise<void> {
        await upsertSetting('settings:browser:active_theme', '');
        this.activeThemeCache = null;
    }

    public async uninstallItem(itemId: string): Promise<void> {
        if (!isValidItemId(itemId)) {
            throw new Error('Invalid item ID.');
        }
        const activeId = await this.getActiveThemeId();
        if (activeId === itemId) {
            await this.deactivateTheme();
        }
        const targetDir = this.resolveItemDir(itemId);
        if (fs.existsSync(targetDir)) {
            fs.rmSync(targetDir, { recursive: true, force: true });
        }
        const installed = await this.getInstalledMap();
        delete installed[itemId];
        await this.saveInstalledMap(installed);
        this.activeThemeCache = null;
    }
}

export const browserManager = new BrowserManager();
