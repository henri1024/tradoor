/** The camera's menu: what to do with a picture of the chart, or of a panel, each with its key. Loaded the first time it opens. */
import { For, type JSX, onMount } from 'solid-js';
import type { SnapAct } from '../lib/capture';
import { useDismiss } from '../lib/dismiss';
import { tl } from '../lib/i18n';
import { Icon } from '../lib/icons';
import { keyLabel } from '../lib/keys';
import './snapshot-menu.css';

/** A window with a plus at its corner: a tab of its own. */
const NewTab = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 20H4V4h16v8M4 9h16M18 15v6M15 18h6" />
  </svg>
);
/** X's own mark. */
const XMark = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z" />
  </svg>
);

interface Row {
  act: SnapAct;
  label: string;
  icon: () => JSX.Element;
  /** Its shortcut's action, or `out` for one that opens a page. */
  key?: string;
  out?: boolean;
}
const TAKE: Row[] = [
  { act: 'save', label: 'Download image', icon: () => <Icon name="dock" size={16} />, key: 'pictureSave' },
  { act: 'copy', label: 'Copy image', icon: () => <Icon name="copy" size={16} />, key: 'picture' },
  { act: 'link', label: 'Copy link', icon: () => <Icon name="link" size={16} />, key: 'pictureLink' },
  { act: 'tab', label: 'Open in new tab', icon: NewTab, out: true },
];
const SHARE: Row[] = [{ act: 'x', label: 'X.com', icon: XMark, out: true }];

/** `under` is the camera; `keys`, whether the shortcuts are this picture's: they take the chart in use. */
export default function SnapshotMenu(props: { under: HTMLElement; keys?: boolean; onPick(act: SnapAct): void; onClose(): void }) {
  let box!: HTMLDivElement;
  useDismiss(() => true, () => props.onClose());
  onMount(() => {
    const room = box.offsetParent?.getBoundingClientRect();
    if (!room) return;
    const at = props.under.getBoundingClientRect();
    // Moved back inside where it would run past the right edge.
    box.style.left = `${Math.max(4, Math.min(at.left - room.left, room.width - box.offsetWidth - 4))}px`;
    box.style.top = `${at.bottom - room.top + 3}px`;
    box.style.maxHeight = `${room.bottom - at.bottom - 8}px`;
  });
  const rows = (list: Row[]) => (
    <For each={list}>
      {(r) => (
        <button role="menuitem" onClick={() => props.onPick(r.act)}>
          {r.icon()}
          <span class="what">{tl(r.label)}</span>
          {r.out ? <Icon name="external" size={12} /> : <span class="key">{props.keys && r.key ? keyLabel(r.key).replaceAll('+', ' + ') : ''}</span>}
        </button>
      )}
    </For>
  );
  return (
    <div class="menu snap-menu" role="menu" aria-label={tl('Chart snapshot')} ref={box} onPointerDown={(e) => e.stopPropagation()}>
      <div class="menu-head">{tl('Chart snapshot')}</div>
      {rows(TAKE)}
      <hr />
      <div class="menu-head">{tl('Share to')}</div>
      {rows(SHARE)}
    </div>
  );
}
