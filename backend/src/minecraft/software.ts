import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../utils/logger';
import { ensureJavaRuntime } from './java';

export type SupportedSoftware = 'paper' | 'purpur' | 'vanilla' | 'fabric' | 'forge' | 'neoforge' | 'spigot' | 'folia' | 'nodejs' | 'python';

export interface InstallOptions {
    serverDir: string;
    software: SupportedSoftware;
    mcVersion: string;
    jarFile: string;
    buildNumber?: string;
    loaderVersion?: string;
    forgeVersion?: string;
    neoforgeVersion?: string;
    serverPort: number;
    serverName: string;
    acceptEula?: boolean;
    onLog?: (line: string) => void;
}

const USER_AGENT = 'Pterodactyl-Node/1.15.2 (https://github.com/JishnuTheGamer/ptero-js)';

async function fetchJson<T = any>(url: string): Promise<T> {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    return (await res.json()) as T;
}

async function fetchText(url: string): Promise<string> {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    return await res.text();
}

async function downloadFileVerified(
    url: string,
    destPath: string,
    expectedHash?: { algorithm: 'sha256' | 'sha1'; hash: string },
    onLog?: (line: string) => void
): Promise<void> {
    onLog?.(`Downloading ${url}`);
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) {
        throw new Error(`Download failed (${res.status})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());

    if (expectedHash && buf.length > 0) {
        const actual = crypto.createHash(expectedHash.algorithm).update(buf).digest('hex');
        if (actual !== expectedHash.hash.toLowerCase()) {
            throw new Error(`Checksum mismatch (${expectedHash.algorithm}) for ${destPath}`);
        }
        onLog?.(`Verified ${expectedHash.algorithm}`);
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, buf);
}

async function runJavaCommand(javaPath: string, args: string[], cwd: string, onLog?: (line: string) => void): Promise<void> {
    return new Promise((resolve, reject) => {
        const proc = spawn(javaPath, args, { cwd, stdio: 'pipe' });

        proc.stdout.on('data', (chunk) => {
            for (const line of chunk.toString().split('\n')) {
                if (line.trim()) onLog?.(line);
            }
        });

        proc.stderr.on('data', (chunk) => {
            for (const line of chunk.toString().split('\n')) {
                if (line.trim()) onLog?.(line);
            }
        });

        proc.on('error', reject);
        proc.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`Java installer terminated with code ${code}`));
        });
    });
}

export function writeEulaFile(serverDir: string, acceptEula = true): void {
    fs.writeFileSync(path.join(serverDir, 'eula.txt'), `eula=${acceptEula ? 'true' : 'false'}\n`, 'utf8');
}

export function writeServerProperties(serverDir: string, serverPort: number, motd?: string): void {
    const propsPath = path.join(serverDir, 'server.properties');
    const defaults: Record<string, string> = {
        'server-ip': '',
        'server-port': String(serverPort),
        'query.port': String(serverPort),
        'motd': motd || 'A Minecraft Server',
        'enable-query': 'false',
        'max-players': '20',
        'online-mode': 'true',
        'view-distance': '8',
        'simulation-distance': '6',
        'sync-chunk-writes': 'false',
        'network-compression-threshold': '256',
        'use-native-transport': 'true',
        'entity-broadcast-range-percentage': '80',
    };

    let existingRaw = '';
    let existingLines: string[] = [];
    const exists = fs.existsSync(propsPath);
    if (exists) {
        existingRaw = fs.readFileSync(propsPath, 'utf8');
        existingLines = existingRaw.split(/\r?\n/);
    }

    const updatedKeys = new Set<string>();
    const outLines: string[] = [];

    for (const line of existingLines) {
        if (!line || line.trim().startsWith('#')) {
            outLines.push(line);
            continue;
        }

        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) {
            outLines.push(line);
            continue;
        }

        const key = line.slice(0, eqIdx).trim();
        if (key in defaults) {
            outLines.push(`${key}=${defaults[key]}`);
            updatedKeys.add(key);
        } else {
            outLines.push(line);
        }
    }

    for (const [k, v] of Object.entries(defaults)) {
        if (!updatedKeys.has(k)) {
            outLines.push(`${k}=${v}`);
        }
    }

    const nextContent = outLines
        .filter((l, idx) => idx > 0 || l !== '')
        .concat(existingNextContent(existingRaw))
        .join('\n');

    fs.writeFileSync(propsPath, nextContent, 'utf8');
}

function existingNextContent(raw: string): string[] {
    const lines = raw.split(/\r?\n/);
    const result: string[] = [];

    let insideSection = false;
    for (const line of lines) {
        if (line.trim().startsWith('#')) {
            insideSection = true;
            result.push(line);
            continue;
        }
        if (insideSection) {
            result.push(line);
        }
    }
    return result;
}

async function installPaperLike(software: 'paper' | 'folia', opts: InstallOptions): Promise<string> {
    const projData = await fetchJson<any>(`https://api.papermc.io/v2/projects/${software}`);
    const versions: string[] = projData.versions || [];

    if (!versions.includes(opts.mcVersion)) {
        opts.onLog?.(`Minecraft version ${opts.mcVersion} not found for ${software}.`);
        throw new Error(`Unsupported ${software} version: ${opts.mcVersion}`);
    }

    const verData = await fetchJson<any>(`https://api.papermc.io/v2/projects/${software}/versions/${opts.mcVersion}`);
    const build = opts.buildNumber && verData.builds.includes(Number(opts.buildNumber))
        ? Number(opts.buildNumber)
        : verData.builds[verData.builds.length - 1];

    if (!build) {
        throw new Error(`No builds found for ${software} ${opts.mcVersion}`);
    }

    const buildData = await fetchJson<any>(`https://api.papermc.io/v2/projects/${software}/versions/${opts.mcVersion}/builds/${build}`);
    const download = Object.values(buildData.downloads)[0] as any;

    if (!download) {
        throw new Error(`Cannot parse download URL for ${software} build ${build}`);
    }

    const jarName = opts.jarFile || `${software}-${opts.mcVersion}.jar`;
    const destPath = path.join(opts.serverDir, jarName);

    await downloadFileVerified(
        `https://api.papermc.io/v2/projects/${software}/versions/${opts.mcVersion}/builds/${build}/downloads/${download.name}`,
        destPath,
        { algorithm: 'sha256', hash: download.sha256 },
        opts.onLog
    );

    return jarName;
}

export async function installServer(opts: InstallOptions): Promise<void> {
    const supported: SupportedSoftware[] = ['paper', 'folia', 'purpur', 'vanilla', 'fabric', 'forge', 'neoforge', 'spigot', 'nodejs', 'python'];
    if (!supported.includes(opts.software)) {
        throw new Error(`Software Type ${opts.software} as Supported Software is not implemented on this panel.`);
    }

    if (opts.software === 'nodejs' || opts.software === 'python') {
        opts.onLog?.(`[${opts.software.toUpperCase()}] Skipping JAR downloads and Java setup. Proceeding as native runtime.`);
        return;
    }

    if (['paper', 'folia'].includes(opts.software)) {
        opts.jarFile = await installPaperLike(opts.software as 'paper' | 'folia', opts);
    } else if (opts.software === 'purpur') {
        const url = `https://api.purpurmc.org/v2/purpur/${encodeURIComponent(opts.mcVersion)}`;
        const json = await fetchJson(url);
        const build = opts.buildNumber && (json as any).builds?.all?.includes(opts.buildNumber)
            ? opts.buildNumber
            : (json as any).builds?.latest;
        const dlUrl = `https://api.purpurmc.org/v2/purpur/${encodeURIComponent(opts.mcVersion)}/${build}/download`;
        const jarName = opts.jarFile || `purpur-${opts.mcVersion}.jar`;
        await downloadFileVerified(dlUrl, path.join(opts.serverDir, jarName), undefined, opts.onLog);
        opts.jarFile = jarName;
    } else if (opts.software === 'vanilla') {
        const vUrl = `https://launchermeta.mojang.com/mc/game/version_manifest_v2.json`;
        const vManifest = await fetchJson(vUrl);
        const version = vManifest.versions.find((v: any) => v.id === opts.mcVersion);
        if (!version) throw new Error(`Vanilla version ${opts.mcVersion} not found.`);
        const detail = await fetchJson(version.url);
        const dl = detail.downloads.server;
        if (!dl) throw new Error(`No server jar found for Vanilla ${opts.mcVersion}`);
        const jarName = opts.jarFile || `server.jar`;
        await downloadFileVerified(dl.url, path.join(opts.serverDir, jarName), undefined, opts.onLog);
        opts.jarFile = jarName;
    } else if (opts.software === 'fabric') {
        const baseUrl = 'https://meta.fabricmc.net/v2/versions';
        const loader = opts.loaderVersion || (await fetchJson(`${baseUrl}/loader`))[0]?.loader?.version;
        const yarn = opts.mcVersion;
        const installer = await fetchJson(`${baseUrl}/installer`);
        const instUrl = installer[0]?.url || 'https://maven.fabricmc.net/net/fabricmc/fabric-installer/0.11.2/fabric-installer-0.11.2.jar';

        const instPath = path.join(opts.serverDir, 'installer.jar');
        await downloadFileVerified(instUrl, instPath, undefined, opts.onLog);

        const javaPath = await ensureJavaRuntime();
        const serverJar = 'server.jar';
        await runJavaCommand(
            javaPath,
            ['-jar', 'installer.jar', 'server', '-mcversion', yarn, '-loader', loader, '-downloadMinecraft'],
            opts.serverDir,
            opts.onLog
        );
        opts.jarFile = opts.jarFile || serverJar;
    } else if (opts.software === 'forge') {
        const forgeUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${opts.mcVersion}-${opts.forgeVersion}/forge-${opts.mcVersion}-${opts.forgeVersion}-installer.jar`;
        const instPath = path.join(opts.serverDir, 'forge-installer.jar');
        await downloadFileVerified(forgeUrl, instPath, undefined, opts.onLog);

        const javaPath = await ensureJavaRuntime();
        await runJavaCommand(
            javaPath,
            ['-jar', 'forge-installer.jar', '--installServer'],
            opts.serverDir,
            opts.onLog
        );

        const runFile = fs.readdirSync(opts.serverDir)
            .find((n) => n.startsWith('run.sh') || (n.endsWith('.jar') && n.includes('universal')));

        if (runFile && runFile.endsWith('.jar')) {
            opts.jarFile = runFile;
        } else {
            const forgeStarter = fs.readdirSync(opts.serverDir).find((n) => n.startsWith('forge-') && n.endsWith('.jar'));
            opts.jarFile = forgeStarter || `forge-${opts.mcVersion}.jar`;
        }
    } else if (opts.software === 'neoforge') {
        const nfUrl = `https://maven.neoforged.net/releases/net/neoforged/neoforge/${opts.mcVersion}-${opts.neoforgeVersion}/neoforge-${opts.mcVersion}-${opts.neoforgeVersion}-installer.jar`;
        const instPath = path.join(opts.serverDir, 'neoforge-installer.jar');
        await downloadFileVerified(nfUrl, instPath, undefined, opts.onLog);

        const javaPath = await ensureJavaRuntime();
        await runJavaCommand(
            javaPath,
            ['-jar', 'neoforge-installer.jar', '--installServer'],
            opts.serverDir,
            opts.onLog
        );

        const starter = fs.readdirSync(opts.serverDir).find((n) => n.startsWith('neoforge-') && n.endsWith('.jar')) || `neoforge-${opts.mcVersion}.jar`;
        opts.jarFile = starter;
    } else if (opts.software === 'spigot') {
        const instPath = path.join(opts.serverDir, 'BuildTools.jar');
        await downloadFileVerified(
            'https://hub.spigotmc.org/jenkins/job/BuildTools/lastSuccessfulBuild/artifact/target/BuildTools.jar',
            instPath,
            undefined,
            opts.onLog
        );
        const javaPath = await ensureJavaRuntime();
        await runJavaCommand(
            javaPath,
            ['-jar', 'BuildTools.jar', '--rev', opts.mcVersion],
            opts.serverDir,
            opts.onLog
        );
        const jar = fs.readdirSync(opts.serverDir).find((n) => n.startsWith('spigot-') && n.endsWith('.jar'));
        opts.jarFile = jar || `spigot-${opts.mcVersion}.jar`;
    }

    writeServerProperties(opts.serverDir, opts.serverPort, opts.serverName);
    if (opts.acceptEula) {
        writeEulaFile(opts.serverDir, true);
    }
}
