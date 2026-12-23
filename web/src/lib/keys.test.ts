/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { actionAt, actionOf, capsOf, keyFor, pressed, refusal } from './keys.ts';

const press = (code: string, mods = '', key = '') => ({ key, code, ctrlKey: mods.includes('c'), altKey: mods.includes('a'), shiftKey: mods.includes('s'), metaKey: mods.includes('m') });

Deno.test('a key is its modifiers and its place on the keyboard, and a modifier alone is none', () => {
  assertEquals(pressed(press('KeyD', 'a', '∂')), 'alt+KeyD');
  assertEquals(pressed(press('', 'a', 'd')), 'alt+KeyD');
  assertEquals(pressed(press('NumpadEnter', 'a')), 'alt+Enter');
  assertEquals(pressed(press('AltLeft', 'a')), '');
  assertEquals(capsOf('ctrl+shift+KeyD'), ['Ctrl', 'Shift', 'D']);
});

Deno.test('a changed key does the action, and the one it had does nothing', () => {
  const own = { rail: 'ctrl+shift+KeyD', magnet: '' };
  assertEquals(actionAt(press('KeyD', 'a'), {}), 'rail');
  assertEquals(actionAt(press('KeyD', 'a'), own), undefined);
  assertEquals(actionAt(press('KeyD', 'cs'), own), 'rail');
  assertEquals(actionAt(press('KeyG', 'a'), own), undefined);
  assertEquals(keyFor('magnet', own), '');
  // A tool with no key of its own can be given one.
  assertEquals(actionOf('F2', { rect: 'F2' }), 'rect');
});

Deno.test('a key the reader gave an action goes before an action that came with it', () => {
  assertEquals(actionAt(press('KeyK', 'as'), {}), 'pictureSave');
  assertEquals(actionAt(press('KeyK', 'as'), { rect: 'alt+shift+KeyK' }), 'rect');
  assertEquals(actionAt(press('KeyK', 'ca'), {}), 'pictureLink');
});

Deno.test('Shift with a key that has none of its own is that key', () => {
  assertEquals(actionAt(press('KeyH', 'as'), {}), 'horizontal');
  assertEquals(actionAt(press('KeyH', 'as'), { rect: 'alt+shift+KeyH' }), 'rect');
});

Deno.test('typing, and keys the page or the browser keeps, are refused', () => {
  for (const k of ['KeyD', 'shift+KeyD', 'Enter']) assertEquals(refusal(k), 'plain');
  for (const k of ['ctrl+KeyZ', 'meta+KeyS', 'ctrl+shift+KeyT', 'alt+Digit1', 'F5', 'ctrl+Digit3']) assertEquals(refusal(k), 'fixed');
  for (const k of ['alt+KeyD', 'F2', 'ctrl+shift+KeyD', 'ctrl+alt+Digit1']) assertEquals(refusal(k), null);
});
