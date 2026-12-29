import { expect, test } from 'bun:test';
import { substitute } from './substitute';

test('$& puts the full match back', () => {
  expect(substitute('$&', '【SYS_HUD | a】', ['a'])).toBe('【SYS_HUD | a】');
  expect(substitute('{{setchatvar::player_status::$1}}$&', '【SYS_HUD | a】', ['a'])).toBe('{{setchatvar::player_status::a}}【SYS_HUD | a】');
});

test('the other references work as before', () => {
  expect(substitute('$0 {{match}} $1 $$ $x', 'full', ['one'])).toBe('full full one $ $x');
  expect(substitute('$$&', 'full', [])).toBe('$&');
});

test('signs inside the matched text are left alone', () => {
  expect(substitute('$&|$1', 'costs $1 & $&', ['$&'])).toBe('costs $1 & $&|$&');
});
