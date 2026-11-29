/**
 * 自定义打击音效的 IndexedDB 存储层。
 * - 只存 Blob 与设置，不存 AudioBuffer（运行时解码后放内存 Map）；
 * - 不依赖任何第三方库；IndexedDB 不可用时静默降级为内存态，不影响游戏。
 */

export const SOUND_DB_NAME = 'rhythm-audio';
export const SOUND_STORE_NAME = 'customSounds';
const SOUND_DB_VERSION = 1;

/** value 结构与需求约定一致：{ blob, fileName, gain, useDefault } */
export interface StoredSound {
  blob: Blob | null;
  fileName: string;
  gain: number;
  useDefault: boolean;
}

export type StoredSoundMap = Record<string, StoredSound>;

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

export class SoundStore {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  readonly available = typeof indexedDB !== 'undefined';

  private open(): Promise<IDBDatabase | null> {
    if (!this.available) return Promise.resolve(null);
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
        let request: IDBOpenDBRequest;
        try {
          request = indexedDB.open(SOUND_DB_NAME, SOUND_DB_VERSION);
        } catch {
          resolve(null);
          return;
        }
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(SOUND_STORE_NAME)) {
            db.createObjectStore(SOUND_STORE_NAME);
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => {
          console.warn('[GlassRhythm] 自定义音效 IndexedDB 打开失败，本次仅保存在内存中。');
          resolve(null);
        };
        request.onblocked = () => resolve(null);
      });
    }
    return this.dbPromise;
  }

  /** 统一事务入口：IndexedDB 不可用时返回 null，调用方按“可玩但不可持久化”处理。 */
  private async run<T>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => Promise<T>,
  ): Promise<T | null> {
    const db = await this.open();
    if (!db) return null;
    try {
      return await new Promise<T | null>((resolve, reject) => {
        let tx: IDBTransaction;
        try {
          tx = db.transaction(SOUND_STORE_NAME, mode);
        } catch {
          reject(new Error('IndexedDB 事务创建失败'));
          return;
        }
        const store = tx.objectStore(SOUND_STORE_NAME);
        let settled: T | null = null;
        action(store)
          .then((value) => {
            settled = value;
          })
          .catch(reject);
        tx.oncomplete = () => resolve(settled);
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中断'));
      });
    } catch (error) {
      console.warn('[GlassRhythm] 自定义音效 IndexedDB 操作失败：', error);
      return null;
    }
  }

  async getAll(): Promise<StoredSoundMap> {
    const result = await this.run('readonly', async (store) => {
      const [keys, values] = await Promise.all([
        requestResult(store.getAllKeys()),
        requestResult(store.getAll()),
      ]);
      const map: StoredSoundMap = {};
      keys.forEach((key, index) => {
        map[String(key)] = values[index] as StoredSound;
      });
      return map;
    });
    return result ?? {};
  }

  async get(id: string): Promise<StoredSound | null> {
    const result = await this.run('readonly', (store) =>
      requestResult(store.get(id)) as Promise<StoredSound | null>,
    );
    return result ?? null;
  }

  async set(id: string, value: StoredSound): Promise<void> {
    await this.run('readwrite', async (store) => {
      await requestResult(store.put(value, id));
    });
  }

  async delete(id: string): Promise<void> {
    await this.run('readwrite', async (store) => {
      await requestResult(store.delete(id));
    });
  }

  async clear(): Promise<void> {
    await this.run('readwrite', async (store) => {
      await requestResult(store.clear());
    });
  }
}
