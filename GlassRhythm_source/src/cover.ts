/**
 * 专辑封面模块：从 MP3 的 ID3 APIC 帧读取封面并生成唯一 Blob URL。
 *
 * 设计边界：本模块只负责“读取 / 生成 URL / 释放 URL”，不操作任何 DOM，
 * 背景显示、兜底样式与呼吸动画由 main.ts 接线，因此现有布局无需改动。
 * 所有图片数据只在浏览器本地处理，不会上传。
 */
// 直接引用浏览器构建：包的 browser 字段指向不存在的 dist/jsmediatags.js，
// 而 Node 入口会 require 可选依赖 react-native-fs，导致打包失败。
import jsmediatags from 'jsmediatags/dist/jsmediatags.min.js';

export type CoverSource = 'id3' | 'manual';

export interface CoverArtwork {
  /** 同一个 URL 同时给背景层与结算界面复用，切歌时统一释放 */
  url: string;
  mime: string;
  source: CoverSource;
  byteLength: number;
}

export interface CoverReadResult {
  /** null 表示应使用程序化兜底背景 */
  artwork: CoverArtwork | null;
  /** 仅用于一次性 console.warn，UI 上不显示错误 */
  reason?: string;
}

interface PictureTag {
  data: number[] | Uint8Array | ArrayBuffer;
  format?: string;
  type?: string;
}

interface TagReadResult {
  tags: Record<string, unknown> & { picture?: PictureTag };
}

export interface TagCallbacks {
  onSuccess: (result: TagReadResult) => void;
  onError: (error: { type?: string; info?: string }) => void;
}

export type TagReader = (file: File, callbacks: TagCallbacks) => void;

const defaultReader: TagReader = (file, callbacks) => jsmediatags.read(file, callbacks);

const SUPPORTED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp']);

const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
};

/** 把 APIC 的 format（如 "image/jpeg" / "JPG"）归一化成浏览器可用的 MIME。 */
export function normalizeMime(format: string | undefined): string | null {
  if (!format) return null;
  const raw = format.trim().toLowerCase().replace(/^\./, '');
  const canonical = raw.startsWith('image/') ? raw : `image/${raw}`;
  const mime = canonical === 'image/jpg' ? 'image/jpeg' : canonical;
  return SUPPORTED_MIME.has(mime) ? mime : null;
}

/** 手动上传时用文件类型 / 扩展名判定格式。 */
export function mimeFromFileName(name: string, declaredType?: string): string | null {
  if (declaredType && SUPPORTED_MIME.has(declaredType.toLowerCase())) return declaredType.toLowerCase();
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXTENSION[ext] ?? null;
}

/** jsmediatags 的 picture.data 通常是 number[]，也可能是 Uint8Array / ArrayBuffer。 */
export function pictureToBytes(picture: PictureTag | undefined): Uint8Array | null {
  if (!picture || picture.data == null) return null;
  const { data } = picture;
  if (data instanceof Uint8Array) return data.length ? data : null;
  if (data instanceof ArrayBuffer) {
    const view = new Uint8Array(data);
    return view.length ? view : null;
  }
  if (Array.isArray(data) && data.length) return Uint8Array.from(data);
  return null;
}

/** 只创建 Blob URL，不复制成 Data URL，避免大图触发 btoa 字符串长度问题。 */
export function createCoverUrl(bytes: Uint8Array, mime: string): string {
  const copy = bytes.slice();
  return URL.createObjectURL(new Blob([copy.buffer as ArrayBuffer], { type: mime }));
}

export function releaseCoverUrl(url: string | null): void {
  if (url) URL.revokeObjectURL(url);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown';
}

/**
 * 读取 MP3 内嵌封面。
 * reader 可注入以便本地测试；生产环境走 jsmediatags.read(file, …)。
 * 任何失败都返回 { artwork: null, reason }，不会 reject、不会打断导入流程。
 */
export function readEmbeddedCover(file: File, reader: TagReader = defaultReader): Promise<CoverReadResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: CoverReadResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    try {
      reader(file, {
        onSuccess: (result) => {
          try {
            const picture = result?.tags?.picture;
            const mime = normalizeMime(picture?.format);
            const bytes = pictureToBytes(picture);
            if (!mime || !bytes) {
              finish({
                artwork: null,
                reason: picture ? 'unsupported-artwork-format' : 'no-apic-frame',
              });
              return;
            }
            finish({
              artwork: {
                url: createCoverUrl(bytes, mime),
                mime,
                source: 'id3',
                byteLength: bytes.length,
              },
            });
          } catch (error) {
            finish({ artwork: null, reason: `picture-decode-failed: ${describeError(error)}` });
          }
        },
        onError: (error) => {
          finish({ artwork: null, reason: `tag-read-failed: ${error?.info ?? error?.type ?? 'unknown'}` });
        },
      });
    } catch (error) {
      finish({ artwork: null, reason: `tag-read-threw: ${describeError(error)}` });
    }
  });
}

/** 手动封面直接复用 File 生成 Blob URL，和自动读取共用同一个缓存字段。 */
export function makeManualCover(file: File): CoverArtwork | null {
  const mime = mimeFromFileName(file.name, file.type);
  if (!mime) return null;
  return {
    url: URL.createObjectURL(file),
    mime,
    source: 'manual',
    byteLength: file.size,
  };
}

/** backdrop-filter 不可用时由 CSS @supports 兜底，这里额外给一次控制台提示。 */
export function supportsBackdropFilter(): boolean {
  if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return false;
  return CSS.supports('backdrop-filter', 'blur(1px)') || CSS.supports('-webkit-backdrop-filter', 'blur(1px)');
}
