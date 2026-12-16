import assert from 'node:assert/strict';
import test from 'node:test';
import { chatDates, localDay } from '../desktop/src/chatDates.ts';

test('conversation dates use local calendar days across midnight and New Year', () => {
  const dates = chatDates(new Date(2026, 0, 1, 0, 3));
  const yesterday = new Date(2025, 11, 31, 23, 59);
  assert.equal(localDay(yesterday), '2025-12-31');
  assert.equal(dates.label(localDay(yesterday)), 'Ontem');
  assert.equal(dates.label('2026-01-01'), 'Hoje');
  assert.equal(dates.label('2025-12-30'), '30 de dezembro de 2025');
  assert.equal(dates.lastMessage(yesterday.getTime() / 1000), 'Ontem');
  assert.equal(dates.lastMessage(new Date(2026, 0, 1, 0, 1).getTime() / 1000), '00:01');
});

test('a conversation open across midnight gets new day labels', () => {
  const before = chatDates(new Date(2026, 1, 28, 23, 59));
  const after = chatDates(new Date(2026, 2, 1, 0, 0));
  assert.equal(before.label('2026-02-28'), 'Hoje');
  assert.equal(after.label('2026-02-28'), 'Ontem');
  assert.equal(after.label('2026-02-27'), '27 de fevereiro de 2026');
});
