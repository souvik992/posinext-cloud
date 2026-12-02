import { createPublicKey, verify } from 'node:crypto';
import { exec, one } from './db.ts';
import type { Db } from './db.ts';
import type { Downloads } from './downloads.ts';
import { HubError } from './hub.ts';

export const UPDATE_PATH = '/v1/desktop-updates/windows-x64';
const ITEM = 'dinepos';
const SETTING = 'desktopUpdate.windowsX64';
const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const SIGNER = 'MCowBQYDK2VwAyEAkQhyHnqHIgHhqo+ACpcY1iia+fwdbqVNO3VUvv82GwQ=';

interface Release { version: string; size: number; sha256: string; notes: string; signature: string }

export class DesktopUpdates {
  private readonly db: Db;
  private readonly downloads: Downloads;
  private readonly signer: ReturnType<typeof createPublicKey>;

  constructor(db: Db, downloads: Downloads, signer = SIGNER) {
    this.db = db;
    this.downloads = downloads;
    this.signer = createPublicKey({ key: Buffer.from(signer, 'base64'), format: 'der', type: 'spki' });
  }

  private parse(value: unknown): Release | null {
    if (!value || typeof value !== 'object') return null;
    const { version, size, sha256, notes, signature } = value as Partial<Release>;
    if (typeof version !== 'string' || !VERSION.test(version) || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > 500_000_000
      || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) || typeof notes !== 'string' || !notes.trim() || notes.length > 1800
      || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return null;
    const payload = JSON.stringify(['dinepos-desktop-update-v1', 'windows-x64', version, size, sha256, notes]);
    if (!verify(null, Buffer.from(payload), this.signer, Buffer.from(signature, 'base64'))) return null;
    return { version, size, sha256, notes, signature };
  }

  private installer(release: Release) {
    const target = this.downloads.uploaded(ITEM, release.version);
    return target?.sha256 === release.sha256 && target.size === release.size ? target : null;
  }

  publish(input: unknown, now: number) {
    const release = this.parse(input);
    if (!release) throw new HubError('VALIDATION', 'The Windows update needs a valid signed release manifest.');
    if (!this.installer(release)) throw new HubError('NOT_AVAILABLE', 'Upload the matching DinePOS installer before publishing the update.', 409);
    exec(this.db, 'INSERT INTO setting (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
      SETTING, JSON.stringify(release), now);
    return release;
  }

  latest(): Release | null {
    const row = one<{ value_json: string }>(this.db, 'SELECT value_json FROM setting WHERE key = ?', SETTING);
    if (!row) return null;
    const release = this.parse(JSON.parse(row.value_json));
    return release && this.installer(release) ? release : null;
  }

  download(version: string) {
    const release = this.latest();
    if (release?.version !== version) throw new HubError('NOT_FOUND', 'This desktop update is not published.', 404);
    const target = this.installer(release);
    const stream = target && this.downloads.open(target);
    if (!target || !stream) throw new HubError('NOT_AVAILABLE', 'The desktop installer is temporarily unavailable.', 503);
    return { target, stream };
  }
}
