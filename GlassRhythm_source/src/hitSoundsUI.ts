/**
 * 打击音效设置 UI：只负责文件选择 / 增益 / 试听 / 恢复默认，不参与判定。
 * 风格沿用“工程制图细线 + 等宽字 + 无圆角卡片”，折叠用 hidden 属性。
 */
import { HIT_SOUND_SLOT_IDS, type HitSoundManager, type HitSoundSlotId } from './hitSounds';

export interface HitSoundUIHandle {
  refresh(): void;
  toggle(open?: boolean): void;
}

function need<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少打击音效设置节点: ${id}`);
  return node as T;
}

function toastStack(): HTMLElement {
  let stack = document.getElementById('toastStack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'toastStack';
    stack.className = 'hitsound-toast-stack';
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }
  return stack;
}

function toast(message: string, kind: 'ok' | 'warn' | 'error' | 'info' = 'info'): void {
  const stack = toastStack();
  const item = document.createElement('div');
  item.className = `hitsound-toast is-${kind}`;
  item.textContent = message;
  stack.appendChild(item);
  window.setTimeout(() => item.classList.add('is-leaving'), 2600);
  window.setTimeout(() => item.remove(), 3000);
}

interface SlotControls {
  row: HTMLElement;
  state: HTMLElement;
  file: HTMLInputElement;
  importBtn: HTMLButtonElement;
  previewBtn: HTMLButtonElement;
  resetBtn: HTMLButtonElement;
  gain: HTMLInputElement;
  gainValue: HTMLOutputElement;
}

export function mountHitSoundUI(manager: HitSoundManager): HitSoundUIHandle {
  const body = need('hitSoundBody');
  const host = need('hitSoundSlots');
  const toggleBtn = need<HTMLButtonElement>('hitSoundToggle');
  const status = need('hitSoundStatus');
  const volume = need<HTMLInputElement>('hitSoundVolume');
  const volumeValue = need<HTMLOutputElement>('hitSoundVolumeValue');
  const rawToggle = need<HTMLInputElement>('hitSoundKeepRaw');
  const holdToggle = need<HTMLInputElement>('hitSoundHoldContinuous');
  const restoreAllBtn = need<HTMLButtonElement>('hitSoundRestoreAll');
  const clearAllBtn = need<HTMLButtonElement>('hitSoundClearAll');

  const controls = new Map<HitSoundSlotId, SlotControls>();
  host.replaceChildren();

  for (const id of HIT_SOUND_SLOT_IDS) {
    const row = document.createElement('div');
    row.className = 'hitsound-row';
    row.dataset.slot = id;
    row.innerHTML = `
      <span class="hitsound-name"></span>
      <span class="hitsound-state" data-role="state">默认</span>
      <input class="hitsound-file" type="file" hidden
        accept=".mp3,.wav,.ogg,.m4a,audio/mpeg,audio/wav,audio/ogg,audio/mp4,audio/x-m4a" />
      <button class="btn tiny" type="button" data-action="import">导入</button>
      <button class="btn tiny" type="button" data-action="preview">试听</button>
      <button class="btn tiny" type="button" data-action="reset">恢复默认</button>
      <label class="hitsound-gain">
        <span>增益</span>
        <input class="hitsound-gain-range" type="range" min="-12" max="6" step="1" value="0"
          aria-label="槽位增益，-12 到正 6 分贝" />
        <output class="hitsound-gain-value" for="">0dB</output>
      </label>
    `;
    const name = row.querySelector<HTMLElement>('.hitsound-name');
    const file = row.querySelector<HTMLInputElement>('.hitsound-file');
    const importBtn = row.querySelector<HTMLButtonElement>('[data-action="import"]');
    const previewBtn = row.querySelector<HTMLButtonElement>('[data-action="preview"]');
    const resetBtn = row.querySelector<HTMLButtonElement>('[data-action="reset"]');
    const gain = row.querySelector<HTMLInputElement>('.hitsound-gain-range');
    const gainValue = row.querySelector<HTMLOutputElement>('.hitsound-gain-value');
    if (!name || !file || !importBtn || !previewBtn || !resetBtn || !gain || !gainValue) {
      throw new Error(`打击音效槽位 UI 构建失败: ${id}`);
    }
    name.textContent = manager.getSlot(id).name;
    gainValue.htmlFor = gain.id || `${id}-gain`;
    if (!gain.id) gain.id = `${id}-gain`;
    host.appendChild(row);

    const state = row.querySelector<HTMLElement>('[data-role="state"]');
    if (!state) throw new Error(`打击音效槽位状态缺失: ${id}`);
    const item: SlotControls = { row, state, file, importBtn, previewBtn, resetBtn, gain, gainValue };
    controls.set(id, item);

    importBtn.addEventListener('click', () => file.click());
    file.addEventListener('change', async () => {
      const selected = file.files?.[0];
      if (!selected) return;
      importBtn.disabled = true;
      importBtn.textContent = '解析中';
      try {
        const result = await manager.importFile(id, selected);
        refresh();
        toast(`${manager.getSlot(id).name} 已导入 ${selected.name}（${result.durationSec.toFixed(2)}s）`, 'ok');
        if (result.warning) toast(result.warning, 'warn');
      } catch (error) {
        toast(error instanceof Error ? error.message : '导入失败', 'error');
      } finally {
        importBtn.disabled = false;
        importBtn.textContent = '导入';
        file.value = '';
      }
    });
    previewBtn.addEventListener('click', async () => {
      previewBtn.disabled = true;
      previewBtn.textContent = '播放中';
      try {
        await manager.preview(id);
      } catch {
        toast('试听失败，请先点击页面任意位置解锁音频', 'error');
      } finally {
        window.setTimeout(() => {
          previewBtn.disabled = false;
          previewBtn.textContent = '试听';
        }, 160);
      }
    });
    resetBtn.addEventListener('click', async () => {
      await manager.restoreDefault(id);
      refresh();
      toast(`${manager.getSlot(id).name} 已恢复默认`, 'ok');
    });
    gain.addEventListener('input', () => {
      void manager.setGainDb(id, Number(gain.value)).then((applied) => {
        gainValue.textContent = `${applied >= 0 ? '+' : ''}${applied}dB`;
      });
    });
  }

  const settings = manager.getSettings();
  volume.value = String(Math.round(settings.volume * 100));
  volumeValue.textContent = `${Math.round(settings.volume * 100)}%`;
  volume.addEventListener('input', () => {
    manager.setVolume(Number(volume.value) / 100);
    volumeValue.textContent = `${volume.value}%`;
  });
  rawToggle.checked = settings.keepRawLength;
  rawToggle.addEventListener('change', () => {
    manager.setKeepRawLength(rawToggle.checked);
    if (rawToggle.checked) toast(manager.warningText, 'warn');
  });
  holdToggle.checked = settings.holdContinuous;
  holdToggle.addEventListener('change', () => {
    manager.setHoldContinuous(holdToggle.checked);
    toast(
      holdToggle.checked
        ? 'Hold 持续音效已开启：tick / tail 仅在导入自定义音效时播放'
        : 'Hold 持续音效已关闭：只在头部命中播放一次',
      'info',
    );
  });

  function armConfirm(button: HTMLButtonElement, action: () => Promise<void>): void {
    const original = button.textContent ?? button.title;
    let timer = 0;
    button.addEventListener('click', async () => {
      if (timer) {
        window.clearTimeout(timer);
        timer = 0;
        button.textContent = original;
        try {
          await action();
          refresh();
          toast(original, 'ok');
        } catch {
          toast('操作失败，请重试', 'error');
        }
        return;
      }
      button.textContent = '再次点击确认';
      toast(`再次点击「${original}」以确认`, 'warn');
      timer = window.setTimeout(() => {
        timer = 0;
        button.textContent = original;
      }, 4000);
    });
  }

  armConfirm(restoreAllBtn, () => manager.restoreAllDefaults());
  armConfirm(clearAllBtn, () => manager.clearAll());

  function toggle(open?: boolean): void {
    const next = open ?? body.hidden;
    body.hidden = !next;
    toggleBtn.textContent = next ? '收起' : '展开';
    toggleBtn.setAttribute('aria-expanded', String(next));
  }

  toggleBtn.addEventListener('click', () => toggle());
  toggle(false);

  function refresh(): void {
    let customCount = 0;
    for (const id of HIT_SOUND_SLOT_IDS) {
      const item = controls.get(id);
      if (!item) continue;
      const slot = manager.getSlot(id);
      item.state.textContent = slot.useDefault ? '默认' : slot.fileName || '自定义音效';
      item.state.dataset.custom = String(!slot.useDefault);
      item.row.dataset.custom = String(!slot.useDefault);
      const db = manager.getGainDb(id);
      item.gain.value = String(db);
      item.gainValue.textContent = `${db >= 0 ? '+' : ''}${db}dB`;
      if (!slot.useDefault) customCount++;
    }
    status.textContent = customCount ? `${customCount} 个自定义` : '全部默认';
  }

  refresh();
  return { refresh, toggle };
}
