import { assertEquals } from 'jsr:@std/assert';
import { MINI_DAYS, MINI_LEAST, MINI_MOST, miniDays } from './minimap-days.ts';

Deno.test('the days back are the usual ones until set, and each stays within what may be set', () => {
  assertEquals(miniDays(null), MINI_DAYS);
  assertEquals(miniDays('138'), MINI_DAYS);
  assertEquals(miniDays([30, 400]), [30, 400]);
  assertEquals(miniDays([0, 1e9]), [MINI_LEAST, MINI_MOST[1]]);
  assertEquals(miniDays([1e9, -5]), [MINI_MOST[0], MINI_LEAST]);
});

Deno.test('a field emptied, or typed as no number, goes back to its usual days', () => {
  // As the settings send them: what was typed, or nothing.
  assertEquals(miniDays(['60', null]), [60, MINI_DAYS[1]]);
  assertEquals(miniDays([null, '90.4']), [MINI_DAYS[0], 90]);
  assertEquals(miniDays(['x', 200]), [MINI_DAYS[0], 200]);
});
