/**
 * The dock: a thin rail down the workspace's edge with an icon for each panel
 * dragged or collapsed into it. Pointing at one slides its group out over the
 * layout; a click keeps it open beside the rail and the layout makes room.
 * With nothing in it, it shows only while a tab is dragged, to drop it on.
 * A docked group is mounted only while it is out, so one put away streams and
 * draws nothing. Not on phones: they have a shell of their own.
 */
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from 'solid-js';
import { dragging, overlay, setDragging } from '../app/ui';
import { unread } from '../lib/alerts';
import { useDismiss } from '../lib/dismiss';
import { pointerDrag } from '../lib/drag';
import { tl } from '../lib/i18n';
import { Icon, type IconName } from '../lib/icons';
import { readPref, writePref } from '../lib/prefs';
import { addDocked, DOCK_SIDES, dockedGroups, dockPanel, setDockRail, undock, type DockSide } from './dock';
import './dock.css';
import { panelTitle, TabsView } from './Layout';
import { activate, findNode, newPanel, PANEL_TITLE, PANEL_TYPES, removePanel, tabsOf, type Panel, type PanelType, type TabsNode } from './model';
import { doc, dockOpen, focusPanel, marketOf, minimapOn, onShow, setDockOpen, switchMinimap, targetChart, timeframeOf, update } from './store';

const ICONS: Record<PanelType, IconName> = { chart: 'candles', tpo: 'tpo', watchlist: 'star', screener: 'filter', values: 'indicators', liquidations: 'droplet', liqmap: 'flame', flow: 'sort', signals: 'flag', alerts: 'alarm', dom: 'vprofile', tape: 'menu', econ: 'calendar', trade: 'send', positions: 'layers' };
/** What a panel's icon can be changed to. */
const PICKS: readonly IconName[] = ['candles', 'linechart', 'tpo', 'footprint', 'vprofile', 'indicators', 'star', 'flag', 'pin', 'alarm', 'calendar', 'filter', 'search', 'sort', 'layers', 'menu', 'droplet', 'flame', 'send', 'chat', 'user', 'eye', 'camera', 'gift', 'folder', 'flask', 'magnet', 'replay', 'info', 'smile'];
const plainIcon = (p: Panel): IconName => ICONS[p.type === 'chart' && p.tpo ? 'tpo' : p.type];
const iconOf = (p: Panel): IconName => PICKS.find((i) => i === p.icon) ?? plainIcon(p);

/** How long the pointer rests on an icon before its panel slides out, and is away before it goes back. */
const OPEN_MS = 200;
const CLOSE_MS = 320;
const SIDE_LABEL: Record<DockSide, string> = { left: 'Dock on the left', right: 'Dock on the right', bottom: 'Dock at the bottom' };

const readSide = (): DockSide => DOCK_SIDES.find((s) => s === readPref('dock')) ?? 'right';

export function Dock() {
  const [side, setSide] = createSignal(readSide());
  const groups = createMemo(() => dockedGroups(doc.root));
  const open = createMemo(() => groups().find((g) => g.id === dockOpen()));
  const [pinned, setPinned] = createSignal(false);
  const [menu, setMenu] = createSignal<{ x: number; y: number; id: string | null } | null>(null);
  const [adding, setAdding] = createSignal<{ x: number; y: number } | null>(null);
  const [over, setOver] = createSignal(false);
  useDismiss(menu, () => setMenu(null));
  useDismiss(adding, () => setAdding(null));
  let strip!: HTMLDivElement;
  let fly: HTMLDivElement | undefined;

  // ------------------------------------------------------------ out and away

  let timer: ReturnType<typeof setTimeout> | undefined;
  let sizing = false;
  /** How far out of the rail it stands: wide at a side, tall at the bottom. */
  const [size, setSize] = createSignal(0);
  const flat = () => side() === 'bottom';

  const close = () => {
    clearTimeout(timer);
    setPinned(false);
    setDockOpen(null);
  };
  /** In use though the pointer is away: a drag, a dialog it opened, a menu, or words being typed in it. */
  const busy = () => pinned() || sizing || !!dragging() || !!overlay() || !!menu() || !!adding() || !!(fly?.contains(document.activeElement) && document.activeElement!.matches('input, textarea, select'));
  const leave = () => {
    clearTimeout(timer);
    if (!dockOpen()) return;
    timer = setTimeout(() => (busy() ? !pinned() && leave() : close()), CLOSE_MS);
  };
  const stay = () => clearTimeout(timer);

  const show = (panelId: string) => {
    clearTimeout(timer);
    const tabs = tabsOf(doc.root, panelId);
    if (!tabs?.dock) return;
    if (tabs.active !== panelId) update((d) => activate(d, tabs.id, panelId));
    setDockOpen(tabs.id);
  };
  const point = (panelId: string) => {
    clearTimeout(timer);
    // One kept out stays until another is clicked.
    if (pinned() || dragging()) return;
    timer = setTimeout(() => show(panelId), OPEN_MS);
  };
  const click = (panelId: string) => {
    const shown = open();
    if (pinned() && shown?.active === panelId) return close();
    show(panelId);
    setPinned(true);
  };
  let host: HTMLElement | null = null;
  onMount(() => (host = strip.parentElement));
  createEffect(() => setDockRail(flat() && groups().length > 0 ? strip : null));
  onCleanup(() => {
    setDockRail(null);
    close();
    host?.style.removeProperty('--dock-room');
  });

  const fit = (px: number): number => {
    const box = strip.parentElement!.getBoundingClientRect();
    return Math.round(Math.min((flat() ? box.height : box.width) * 0.8, Math.max(flat() ? 160 : 240, px)));
  };
  createEffect(
    on([() => open()?.id, side], () => {
      const g = open();
      if (g?.dock) setSize(fit(g.dock[flat() ? 1 : 0]));
    }),
  );
  // Kept open, the layout stands beside it; only looked at, it lies over the layout.
  createEffect(() => strip.parentElement?.style.setProperty('--dock-room', pinned() && open() ? `${size()}px` : '0px'));
  // The group gone from the dock — put back, closed, another desktop — with it out.
  createEffect(() => dockOpen() && !open() && close());

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && dockOpen() && !overlay() && !menu() && !adding()) close();
  };
  addEventListener('keydown', onKey);
  onCleanup(() => removeEventListener('keydown', onKey));

  // A chart put away is not the one a watchlist drives: the first on show is.
  createEffect(() => {
    const used = targetChart();
    const tabs = used && tabsOf(doc.root, used.id);
    if (!tabs?.dock || tabs.id === dockOpen()) return;
    const next = Object.values(doc.panels).find((p) => p.type === 'chart' && onShow(p));
    if (next) focusPanel(next.id);
  });

  // ------------------------------------------------------------ its size

  const resize = (e: PointerEvent) => {
    e.preventDefault();
    const g = open();
    if (!g) return;
    const from = size();
    const { clientX: x, clientY: y } = e;
    sizing = true;
    const stop = pointerDrag(
      (ev) => setSize(fit(from + (flat() ? y - ev.clientY : side() === 'right' ? x - ev.clientX : ev.clientX - x))),
      () => {
        sizing = false;
        update((d) => {
          const n = findNode(d.root, g.id);
          if (n?.kind === 'tabs' && n.dock) n.dock = flat() ? [n.dock[0], size()] : [size(), n.dock[1]];
        });
      },
    );
    onStop = stop;
  };
  let onStop = () => {};
  onCleanup(() => onStop());

  // ------------------------------------------------------------ menus

  /** A menu by the pointer, whole in the window. */
  const at = (e: MouseEvent, height: number) => ({ x: Math.max(4, Math.min(e.clientX, innerWidth - 280)), y: Math.max(4, Math.min(e.clientY, innerHeight - height)) });
  const openMenu = (e: MouseEvent, id: string | null) => {
    e.preventDefault();
    e.stopPropagation();
    setAdding(null);
    setMenu({ ...at(e, id ? 330 : 100), id });
  };
  const run = (f: () => void) => () => {
    setMenu(null);
    f();
  };
  const pickSide = (s: DockSide) => {
    setSide(s);
    writePref('dock', s);
  };
  const add = (type: PanelType) => {
    setAdding(null);
    // As a panel added beside a chart: it follows the one in use.
    const from = targetChart();
    const panel = newPanel(type, from ? { link: from.link, market: marketOf(from), timeframe: timeframeOf(from) } : undefined);
    update((d) => addDocked(d, panel));
  };

  return (
    <>
      <div
        ref={strip}
        class={`dock ${side()}`}
        classList={{ over: over(), empty: groups().length === 0, dropping: !!dragging() }}
        role="toolbar"
        aria-label={tl('Dock')}
        onPointerLeave={leave}
        onContextMenu={(e) => openMenu(e, null)}
        onDragOver={(e) => {
          if (!dragging()) return;
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          const id = dragging();
          setOver(false);
          // Docked first: the rail stays from then on, and is not taken down as the drag ends.
          if (id) update((d) => void dockPanel(d, id));
          setDragging(null);
        }}
      >
        <For each={groups()}>
          {(g) => (
            <div class="dock-group" data-group={g.id}>
              <For each={g.panels}>
                {(id) => (
                  <Show when={doc.panels[id]}>
                    {(p) => (
                      <button
                        class="dock-item"
                        classList={{ on: dockOpen() === g.id && g.active === id, kept: pinned() && dockOpen() === g.id && g.active === id }}
                        aria-label={panelTitle(p())}
                        data-tip={pinned() ? panelTitle(p()) : undefined}
                        draggable="true"
                        onDragStart={(e) => {
                          clearTimeout(timer);
                          e.dataTransfer?.setData('text/plain', id);
                          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
                          // Changing the page during dragstart cancels the drag in Chromium.
                          requestAnimationFrame(() => {
                            close();
                            setDragging(id);
                          });
                        }}
                        onDragEnd={() => setDragging(null)}
                        aria-expanded={dockOpen() === g.id && g.active === id}
                        onPointerEnter={() => point(id)}
                        onClick={() => click(id)}
                        onContextMenu={(e) => openMenu(e, id)}
                      >
                        <Icon name={iconOf(p())} size={17} />
                        <Show when={p().type === 'alerts' && unread() > 0}>
                          <i class="dock-dot" />
                        </Show>
                      </button>
                    )}
                  </Show>
                )}
              </For>
            </div>
          )}
        </For>
        <button class="dock-item dock-add" aria-label={tl('Add a panel to the dock')} data-tip="Add a panel to the dock" onPointerDown={(e) => adding() && e.stopPropagation()} onClick={(e) => (adding() ? setAdding(null) : setAdding(at(e, 380)))}>
          <Icon name={dragging() ? 'dock' : 'plus'} size={dragging() ? 18 : 14} />
        </button>
      </div>
      <Show when={open()} keyed>
        {(g: TabsNode) => (
          <div ref={fly} class={`dock-fly ${side()}`} classList={{ kept: pinned() }} style={{ [flat() ? 'height' : 'width']: `${size()}px` }} onPointerEnter={stay} onPointerLeave={leave}>
            <TabsView node={g} />
            <div class="dock-size" aria-hidden="true" onPointerDown={resize} />
          </div>
        )}
      </Show>
      <Show when={adding()}>
        {(m) => (
          <div class="menu dock-menu" style={{ left: `${m().x}px`, top: `${m().y}px` }} onPointerDown={(e) => e.stopPropagation()}>
            <For each={PANEL_TYPES}>
              {(type) => (
                <button onClick={() => add(type)}>
                  <Icon name={ICONS[type]} size={13} />
                  <span>{tl(PANEL_TITLE[type])}</span>
                </button>
              )}
            </For>
            <hr />
            <button
              onClick={() => {
                setAdding(null);
                switchMinimap();
              }}
            >
              <Icon name={minimapOn() ? 'check' : 'linechart'} size={13} />
              <span>{tl('Minimap')}</span>
            </button>
          </div>
        )}
      </Show>
      <Show when={menu()}>
        {(m) => (
          <div class="menu dock-menu" style={{ left: `${m().x}px`, top: `${m().y}px` }} onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
            <Show when={m().id}>
              {(id) => (
                <>
                  <button
                    onClick={run(() => {
                      const tabs = tabsOf(doc.root, id());
                      if (tabs) update((d) => undock(d, tabs.id));
                    })}
                  >
                    <Icon name="undock" size={13} />
                    <span>{tl('Back to its place in the layout')}</span>
                  </button>
                  <button onClick={run(() => update((d) => removePanel(d, id())))}>
                    <Icon name="close" size={13} />
                    <span>{tl('Close panel')}</span>
                  </button>
                  <hr />
                  <div class="menu-head">{tl('Icon')}</div>
                  <div class="dock-icons">
                    <For each={PICKS}>
                      {(name) => (
                        <button
                          aria-label={name}
                          classList={{ cur: !!doc.panels[id()] && iconOf(doc.panels[id()]!) === name }}
                          onClick={run(() =>
                            update((d) => {
                              const p = d.panels[id()];
                              if (p) p.icon = name === plainIcon(p) ? undefined : name;
                            }),
                          )}
                        >
                          <Icon name={name} size={15} />
                        </button>
                      )}
                    </For>
                  </div>
                  <hr />
                </>
              )}
            </Show>
            <For each={DOCK_SIDES}>
              {(s) => (
                <button onClick={run(() => pickSide(s))}>
                  <Icon name={s === side() ? 'check' : 'dock'} size={13} />
                  <span>{tl(SIDE_LABEL[s])}</span>
                </button>
              )}
            </For>
          </div>
        )}
      </Show>
    </>
  );
}
