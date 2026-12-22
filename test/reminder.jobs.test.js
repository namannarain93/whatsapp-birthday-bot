const test = require('node:test');
const assert = require('node:assert/strict');
const moment = require('moment-timezone');

const TZ = 'Asia/Kolkata';
const PHONE = '911234567890';

function inject(modulePath, exports) {
  const filename = require.resolve(modulePath);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

// Loads the real day-before and day-of jobs against a mocked db.js and
// whatsapp.service. `events` are stored birthdays; created_at is a UTC instant.
// The fake getBirthdaysForReminder applies the same rule as the SQL in
// birthday.repository.js: drop events created on `todayDate` in the user's timezone.
function createHarness(events) {
  const sent = [];
  const reminderQueries = [];

  inject('../db.js', {
    pool: { query: async () => ({ rows: [], rowCount: 0 }) },
    getAllUsers: async () => [{ phone: PHONE, timezone: TZ }],
    hasReminderBeenSentToday: async () => false,
    logReminderSent: async () => {},
    // Unfiltered lookup (no created-today exclusion), as in the real repository
    getBirthdaysForDate: async (phone, day, month) =>
      events.filter(e => e.day === day && e.month.toLowerCase() === month.toLowerCase()),
    getBirthdaysForReminder: async (phone, day, month, timezone, todayDate) => {
      reminderQueries.push({ phone, day, month, timezone, todayDate });
      return events.filter(e =>
        e.day === day &&
        e.month.toLowerCase() === month.toLowerCase() &&
        (!e.created_at || moment(e.created_at).tz(timezone).format('YYYY-MM-DD') !== todayDate)
      );
    }
  });
  inject('../src/services/whatsapp.service.js', {
    sendTemplateMessage: async (phone, template, params) => {
      sent.push({ phone, template, params });
    }
  });

  for (const mod of ['../src/jobs/eventDetailsReminder.job', '../src/jobs/reminder.job']) {
    delete require.cache[require.resolve(mod)];
  }
  const { sendDayBeforeReminders } = require('../src/jobs/eventDetailsReminder.job');
  const { sendBirthdayReminders } = require('../src/jobs/reminder.job');

  return { sent, reminderQueries, sendDayBeforeReminders, sendBirthdayReminders };
}

// Runs fn with the clock pinned to the given instant.
async function at(isoInstant, fn) {
  const realNow = moment.now;
  moment.now = () => new Date(isoInstant).getTime();
  try {
    await fn();
  } finally {
    moment.now = realNow;
  }
}

const birthday = (name, createdAtIso) => ({
  name, day: 18, month: 'May', type: 'birthday', year: null, relationship: null,
  created_at: new Date(createdAtIso)
});

// 17 May 2026, 10:30 AM IST (a scheduler run after 9 AM, the day before)
const MAY_17_1030_IST = '2026-05-17T05:00:00Z';
// 18 May 2026, 10:30 AM IST (a scheduler run after 9 AM, on the birthday)
const MAY_18_1030_IST = '2026-05-18T05:00:00Z';

test('day-before: birthday saved the previous day (16 May) gets the 17 May reminder', async () => {
  // Saved 16 May, 8 PM IST
  const h = createHarness([birthday('Asha', '2026-05-16T14:30:00Z')]);
  await at(MAY_17_1030_IST, h.sendDayBeforeReminders);

  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].template, 'event_details_reminder_2');
  assert.match(h.sent[0].params[0], /Asha's birthday on 18 May/);
  assert.deepEqual(h.reminderQueries, [
    { phone: PHONE, day: 18, month: 'May', timezone: TZ, todayDate: '2026-05-17' }
  ]);
});

test('day-before: birthday saved on the day before (17 May) is skipped', async () => {
  const h = createHarness([
    // Saved 17 May, 10 AM IST
    birthday('Ravi', '2026-05-17T04:30:00Z'),
    // Saved 17 May, 12:30 AM IST, which is still 16 May in UTC: the user's
    // timezone decides what "today" is
    birthday('Meera', '2026-05-16T19:00:00Z')
  ]);
  await at(MAY_17_1030_IST, h.sendDayBeforeReminders);

  assert.equal(h.sent.length, 0);
});

test('day-before: only the newly saved birthday is dropped from a mixed batch', async () => {
  const h = createHarness([
    birthday('Asha', '2026-05-01T06:00:00Z'), // saved weeks ago
    birthday('Ravi', '2026-05-17T04:30:00Z')  // saved today
  ]);
  await at(MAY_17_1030_IST, h.sendDayBeforeReminders);

  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].params[0], /Asha's birthday/);
  assert.doesNotMatch(h.sent[0].params[0], /Ravi/);
});

test('day-of: birthday saved on the birthday itself (18 May) is skipped', async () => {
  // Saved 18 May, 9:45 AM IST
  const h = createHarness([birthday('Ravi', '2026-05-18T04:15:00Z')]);
  await at(MAY_18_1030_IST, h.sendBirthdayReminders);

  assert.equal(h.sent.length, 0);
});

test('day-of: previously saved birthday still gets the 18 May reminder', async () => {
  // Saved 17 May, 10 AM IST (skipped by the day-before reminder, but not here)
  const h = createHarness([birthday('Ravi', '2026-05-17T04:30:00Z')]);
  await at(MAY_18_1030_IST, h.sendBirthdayReminders);

  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].template, 'event_details_reminder_3');
  assert.match(h.sent[0].params[0], /Ravi's birthday/);
});
