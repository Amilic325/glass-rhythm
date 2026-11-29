/**
 * Node 环境下的最小浏览器桩：只实现 smoke test 用到的 Web Audio / DOM API。
 * 让真实的 analyzer / chart / player / renderer 代码可以在本地跑通。
 */
import type { ChartNote } from '../src/types';

let fixtureSeq = 0;

/** 构造测试用 note：自动补齐 id / judged / result / status，Hold 自动补齐 headTime/tailTime */
export function mkNote(input: Record<string, unknown>): ChartNote {
  const base = {
    id: `fixture-${fixtureSeq++}`,
    judged: false,
    result: null,
    status: 'pending',
    ...input,
  } as Record<string, unknown>;
  if (base.type === 'hold' && base.headTime == null) base.headTime = base.time;
  if (base.type === 'hold' && base.tailTime == null) {
    base.tailTime = Number(base.headTime) + Number(base.duration ?? 0);
  }
  return base as unknown as ChartNote;
}

/** 可控的假时钟：模拟 AudioContext.currentTime */
export const fakeClock = { time: 0 };

class FakeParam {
  value = 0.8;
  setTargetAtTime(value: number): void {
    this.value = value;
  }
  setValueAtTime(value: number): void {
    this.value = value;
  }
  linearRampToValueAtTime(value: number): void {
    this.value = value;
  }
  exponentialRampToValueAtTime(value: number): void {
    this.value = value;
  }
  cancelScheduledValues(): void {}
}

class FakeGain {
  gain = new FakeParam();
  connect(): void {}
  disconnect(): void {}
}

class FakeFilter {
  type = 'lowpass';
  frequency = new FakeParam();
  Q = new FakeParam();
  connect(): void {}
  disconnect(): void {}
}

class FakeCompressor {
  threshold = new FakeParam();
  knee = new FakeParam();
  ratio = new FakeParam();
  attack = new FakeParam();
  release = new FakeParam();
  connect(): void {}
  disconnect(): void {}
}

class FakeBufferSource {
  buffer: unknown = null;
  onended: (() => void) | null = null;
  connect(): void {}
  disconnect(): void {}
  start(): void {}
  stop(): void {}
}

class FakeAnalyser {
  fftSize = 512;
  smoothingTimeConstant = 0.8;
  frequencyBinCount = 256;
  /** 默认静音；封面低频呼吸测试可临时覆盖返回值 */
  lowEnergy = 0;
  getByteFrequencyData(array: Uint8Array): void {
    array.fill(Math.round(this.lowEnergy * 255));
  }
  getFloatTimeDomainData(array: Float32Array): void {
    array.fill(0);
  }
  connect(): void {}
  disconnect(): void {}
}

export const fakeAnalyser = new FakeAnalyser();

class FakeOscillator {
  type = 'sine';
  frequency = {
    setValueAtTime(): void {},
    exponentialRampToValueAtTime(): void {},
  };
  connect(): void {}
  start(): void {}
  stop(): void {}
}

class FakeAudioContext {
  state = 'running';
  sampleRate = 44100;
  destination = {};
  get currentTime(): number {
    return fakeClock.time;
  }
  createGain(): FakeGain {
    return new FakeGain();
  }
  createBiquadFilter(): FakeFilter {
    return new FakeFilter();
  }
  createDynamicsCompressor(): FakeCompressor {
    return new FakeCompressor();
  }
  createBufferSource(): FakeBufferSource {
    return new FakeBufferSource();
  }
  createOscillator(): FakeOscillator {
    return new FakeOscillator();
  }
  createAnalyser(): FakeAnalyser {
    return fakeAnalyser;
  }
  async resume(): Promise<void> {
    this.state = 'running';
  }
}

export interface StubElement {
  tagName: string;
  className: string;
  innerHTML: string;
  textContent: string;
  style: Record<string, unknown> & {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): void;
  };
  classList: {
    add(name: string): void;
    remove(name: string): void;
    contains(name: string): boolean;
    toggle(name: string, force: boolean): void;
  };
  dataset: Record<string, string>;
  hidden: boolean;
  offsetWidth: number;
  offsetTop: number;
  offsetHeight: number;
  clientHeight: number;
  children: StubElement[];
  parentElement: StubElement | null;
  appendChild(child: StubElement): StubElement;
  remove(): void;
  addEventListener(): void;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  querySelector(selector: string): StubElement | null;
  querySelectorAll(selector: string): StubElement[];
}

/** 创建最小 DOM 元素：className / classList 双向同步，足够 renderer 使用 */
export function makeElement(tagName = 'div'): StubElement {
  const classes = new Set<string>();
  let currentClassName = '';
  const style = {} as StubElement['style'];
  const attributes = new Map<string, string>();
  let htmlSource = '';
  style.setProperty = (name: string, value: string) => {
    (style as Record<string, unknown>)[name] = value;
  };
  style.removeProperty = (name: string) => {
    delete (style as Record<string, unknown>)[name];
  };

  const sync = () => {
    currentClassName = Array.from(classes).join(' ');
  };

  const element: StubElement = {
    tagName: tagName.toUpperCase(),
    // 最小 innerHTML 解析：只展开 <span class="..."> / <i class="...">，
    // 供 renderer 缓存 hold-body / hold-tail 子元素，不引入完整 DOM 实现。
    get innerHTML(): string { return htmlSource; },
    set innerHTML(value: string) {
      htmlSource = String(value);
      element.children.length = 0;
      for (const match of htmlSource.matchAll(/<(span|i)\s+class="([^"]+)"><\/\1>/g)) {
        const child = makeElement(match[1]);
        child.className = match[2];
        element.appendChild(child);
      }
    },
    textContent: '',
    style,
    dataset: {},
    hidden: false,
    offsetWidth: 0,
    offsetTop: 0,
    offsetHeight: 2,
    clientHeight: 400,
    children: [],
    parentElement: null,
    get className(): string {
      return currentClassName;
    },
    set className(value: string) {
      classes.clear();
      value
        .split(/\s+/)
        .filter(Boolean)
        .forEach((name) => classes.add(name));
      sync();
    },
    classList: {
      add: (name: string) => {
        classes.add(name);
        sync();
      },
      remove: (name: string) => {
        classes.delete(name);
        sync();
      },
      contains: (name: string) => classes.has(name),
      toggle: (name: string, force: boolean) => {
        if (force) classes.add(name);
        else classes.delete(name);
        sync();
      },
    },
    appendChild(child) {
      child.parentElement = element;
      element.children.push(child);
      return child;
    },
    remove() {
      if (element.parentElement) {
        const index = element.parentElement.children.indexOf(element);
        if (index >= 0) element.parentElement.children.splice(index, 1);
      }
      element.parentElement = null;
    },
    addEventListener() {},
    setAttribute(name, value) {
      attributes.set(name, value);
    },
    getAttribute(name) {
      return attributes.get(name) ?? null;
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    querySelector(selector) {
      return element.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      // 同时支持 .class 与 #id：结算面板用 id 查询，渲染器用 class 查询
      const tokens = selector.split(',').map((item) => {
        const token = item.trim();
        return token.startsWith('#')
          ? { kind: 'id', value: token.slice(1) }
          : { kind: 'class', value: token.replace(/^\./, '') };
      });
      return element.children.filter((child) => {
        const names = child.className.split(/\s+/).filter(Boolean);
        return tokens.some((token) =>
          token.kind === 'id'
            ? child.getAttribute('id') === token.value
            : names.includes(token.value),
        );
      });
    },
  };
  return element;
}

/** 构造 4 条轨道 + 判定线的 stage */
export function createStageStub(laneCount = 4): { stage: StubElement; lanes: StubElement[] } {
  const stage = makeElement('section');
  const lanes: StubElement[] = [];
  for (let i = 0; i < laneCount; i++) {
    const lane = makeElement('div');
    lane.className = 'lane';
    lane.clientHeight = 400;
    lane.offsetTop = 0;
    stage.appendChild(lane);
    lanes.push(lane);
  }
  const judge = makeElement('div');
  judge.className = 'judge-line';
  judge.offsetTop = 326;
  judge.offsetHeight = 2;
  stage.appendChild(judge);
  return { stage, lanes };
}

// 全局桩必须在 src 模块求值前安装
const localStorageStore = new Map<string, string>();
(globalThis as unknown as { window: unknown }).window = {
  AudioContext: FakeAudioContext,
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
  localStorage: {
    getItem: (key: string) => localStorageStore.get(key) ?? null,
    setItem: (key: string, value: string) => {
      localStorageStore.set(key, String(value));
    },
    removeItem: (key: string) => {
      localStorageStore.delete(key);
    },
    clear: () => localStorageStore.clear(),
  },
};
(globalThis as unknown as { document: unknown }).document = {
  hidden: false,
  createElement: (tag: string) => makeElement(tag),
};
(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (
  callback: (time: number) => void,
) => setTimeout(() => callback(performance.now()), 0);
(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = (
  id: number,
) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
