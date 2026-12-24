/**
 * What the dock does to a layout. A docked group stays in the tree with its
 * share (`TabsNode.dock`), so the rest closes over its place and it goes back
 * exactly where it was. Loaded with the dock itself.
 */
import { createSignal } from 'solid-js';
import { findNode, findParent, movePanel, normalize, tabsOf, uid, type LayoutNode, type Panel, type TabsNode, type WorkspaceDoc } from './model';

export type DockSide = 'left' | 'right' | 'bottom';
export const DOCK_SIDES: readonly DockSide[] = ['left', 'right', 'bottom'];

/** The dock's rail while it stands at the bottom with something in it: the minimap takes the rest of its row. */
export const [dockRail, setDockRail] = createSignal<HTMLElement | null>(null);

/** What a panel put straight into the dock slides out at. */
export const DOCK_SIZE: [number, number] = [340, 460];

export const dockedGroups = (node: LayoutNode): TabsNode[] => (node.kind === 'tabs' ? (node.dock ? [node] : []) : node.children.flatMap(dockedGroups));

const groups = (node: LayoutNode): number => (node.kind === 'tabs' ? (node.dock ? 0 : 1) : node.children.reduce((n, c) => n + groups(c), 0));

/** One panel into the dock: its whole group when it is alone in it, else a group of its own cut from it. */
export function dockPanel(doc: WorkspaceDoc, panelId: string): boolean {
  const from = tabsOf(doc.root, panelId);
  if (!from || from.dock) return false;
  if (from.panels.length === 1) {
    if (groups(doc.root) < 2) return false;
    from.dock = [...DOCK_SIZE];
    return true;
  }
  movePanel(doc, panelId, from.id, 'right');
  const own = tabsOf(doc.root, panelId)!;
  own.dock = [...DOCK_SIZE];
  // The group it left keeps the room it had: the split halved it.
  const parent = findParent(doc.root, own.id);
  const at = parent?.children.findIndex((c) => c.id === from.id) ?? -1;
  if (parent && at >= 0) {
    const all = parent.sizes.reduce((a, b) => a + b, 0) + parent.sizes[parent.children.indexOf(own)]!;
    parent.sizes[at]! += parent.sizes[parent.children.indexOf(own)]!;
    parent.sizes = parent.sizes.map((s) => s / all);
  }
  return true;
}

/** A new panel straight into the dock; taken out, it stands down the layout's right. */
export function addDocked(doc: WorkspaceDoc, panel: Panel): void {
  doc.panels[panel.id] = panel;
  const tabs: TabsNode = { kind: 'tabs', id: uid('tabs'), panels: [panel.id], active: panel.id, dock: [...DOCK_SIZE] };
  doc.root = normalize({ kind: 'split', id: uid('split'), dir: 'row', sizes: [0.75, 0.25], children: [doc.root, tabs] })!;
}

/** A group into the dock at the size it stands, no smaller than reads; or back to its place. */
export function toggleDock(doc: WorkspaceDoc, tabsId: string, box: { width: number; height: number }): void {
  const node = findNode(doc.root, tabsId);
  if (node?.kind !== 'tabs') return;
  if (node.dock) delete node.dock;
  else node.dock = [Math.max(280, Math.round(box.width)), Math.max(260, Math.round(box.height))];
}

/** Back to its place in the layout. */
export function undock(doc: WorkspaceDoc, tabsId: string): void {
  const node = findNode(doc.root, tabsId);
  if (node?.kind === 'tabs') delete node.dock;
}
