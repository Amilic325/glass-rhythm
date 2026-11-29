/** 一次性验证：构造带 ID3v2.3 APIC 帧的 MP3，确认 jsmediatags 能读出封面字节。 */
import jsmediatags from 'jsmediatags/dist/jsmediatags.min.js';

// Node 没有 FileReader；浏览器原生提供，这里只补最小实现以走通同一条解析链路。
globalThis.FileReader = class {
  result = null;
  onloadend = null;
  onerror = null;
  onabort = null;
  readAsArrayBuffer(blob) {
    blob
      .arrayBuffer()
      .then((buffer) => {
        this.result = buffer;
        this.onloadend?.({ target: this });
      })
      .catch((error) => this.onerror?.(error));
  }
};

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

function syncSafe(size) {
  return Buffer.from([(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]);
}

function makeApicMp3(image) {
  const body = Buffer.concat([
    Buffer.from([0]),
    Buffer.from('image/jpeg\0', 'ascii'),
    Buffer.from([3]),
    Buffer.from([0]),
    image,
  ]);
  const frame = Buffer.alloc(10);
  frame.write('APIC', 0, 'ascii');
  frame.writeUInt32BE(body.length, 4);
  const header = Buffer.alloc(10);
  header.write('ID3', 0, 'ascii');
  header[3] = 3;
  syncSafe(body.length + frame.length).copy(header, 6);
  return Buffer.concat([header, frame, body, Buffer.alloc(64, 0xff)]);
}

const bytes = makeApicMp3(jpeg);
console.log(`合成带封面 MP3：${bytes.length} 字节，内嵌 JPEG ${jpeg.length} 字节`);

await new Promise((resolve) => {
  jsmediatags.read(new Blob([bytes]), {
    onSuccess(result) {
      const picture = result.tags?.picture;
      if (!picture) {
        console.error('未读到 APIC 帧');
        process.exitCode = 1;
      } else {
        const data = Array.from(picture.data);
        const ok = picture.format === 'image/jpeg' && data.join(',') === jpeg.join(',');
        console.log(`APIC 读取：format=${picture.format} bytes=${data.length} 校验=${ok ? '通过' : '失败'}`);
        if (!ok) process.exitCode = 1;
      }
      resolve();
    },
    onError(error) {
      console.error('jsmediatags 读取失败：', error);
      process.exitCode = 1;
      resolve();
    },
  });
});
