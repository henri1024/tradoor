/// <reference lib="deno.ns" />
/// <reference lib="dom" />
import { assertEquals } from 'jsr:@std/assert@1';
import { boxOf, sizeOf, type Still } from './still.ts';

const text = (align: CanvasTextAlign, baseline: CanvasTextBaseline): Still['texts'][number] => [-1, 100, 50, '1.00', '#ffffff', align, baseline, 20, 0, '#000000', 0];

Deno.test('a text has its box around it wherever it is anchored', () => {
  assertEquals(boxOf(text('left', 'middle'), 40, 2), [100, 36, 40, 28]);
  assertEquals(boxOf(text('center', 'top'), 40, 2), [80, 46, 40, 28]);
  assertEquals(boxOf(text('right', 'bottom'), 40, 1), [60, 28, 40, 24]);
});

Deno.test('a card is asked for in whole pixels of the screen', () => {
  assertEquals(sizeOf(472.5, 264.9, 1, 2), { w: 472, h: 264, dpr: 1 });
  assertEquals(sizeOf(400, 225, 1.25, 2), { w: 500, h: 281, dpr: 1.25 });
  assertEquals(sizeOf(343, 193, 3, 2), { w: 686, h: 386, dpr: 2 });
});
