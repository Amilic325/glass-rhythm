/**
 * jsmediatags 3.9.x 未随包发布 TypeScript 声明，这里只声明本项目用到的 API。
 * 浏览器环境由 File/Blob 读取 ID3 标签；APIC 帧暴露为 tags.picture。
 */
declare module 'jsmediatags/dist/jsmediatags.min.js' {
  export interface JsMediaPicture {
    data: number[] | Uint8Array | ArrayBuffer;
    format?: string;
    type?: string;
    description?: string;
  }

  export interface JsMediaTags {
    tags: Record<string, unknown> & {
      picture?: JsMediaPicture;
      title?: { data: string };
      artist?: { data: string };
      album?: { data: string };
    };
  }

  export interface JsMediaCallbacks {
    onSuccess(result: JsMediaTags): void;
    onError(error: { type?: string; info?: string }): void;
  }

  const jsmediatags: {
    read(file: Blob, callbacks: JsMediaCallbacks): void;
  };

  export default jsmediatags;
}
