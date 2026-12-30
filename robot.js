const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const PROFILE_URL =
  'https://booksy.com/en-us/432840_believe-beauty-salon_hair-salon_107079_coto-laurel/staffer/1764620';
const DATA_FILE = path.join(__dirname, 'horarios.json');
const TIMEZONE = 'America/Puerto_Rico';
const MAX_DAYS_TO_SCAN = 14;

function normalizeTime(raw) {
  const clean = raw.trim().toUpperCase().replace(/\s+/g, ' ');
  const match = clean.match(/^(\d{1,2}):(\d{2})(?:\s?(AM|PM))?$/);
  if (!match) return null;

  let hour = parseInt(match[1], 10);
  const minute = match[2];
  let period = match[3];

  if (!period) {
    period = hour >= 12 ? 'PM' : 'AM';
    if (hour === 0) hour = 12;
    else if (hour > 12) hour -= 12;
  } else if (hour === 0) {
    hour = 12;
  }

  return `${hour}:${minute} ${period}`;
}

function toMinutes(timeStr) {
  const match = timeStr.match(/^(\d{1,2}):(\d{2})\s(AM|PM)$/);
  if (!match) return 0;
  let hour = parseInt(match[1], 10);
  const minute = parseInt(match[2], 10);
  const period = match[3];
  if (period === 'PM' && hour !== 12) hour += 12;
  if (period === 'AM' && hour === 12) hour = 0;
  return hour * 60 + minute;
}

function formatLocalTime(date) {
  return date.toLocaleTimeString('es-PR', {
    timeZone: TIMEZONE,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
}

function formatLocalDate(date) {
  return date.toLocaleDateString('en-CA', { timeZone: TIMEZONE });
}

function addDays(dateStr, offset) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offset));
  return dt.toISOString().slice(0, 10);
}

async function extractVisibleSlots(page) {
  const bodyText = await page.innerText('body').catch(() => '');
  const rawMatches = bodyText.match(/\b([0-2]?\d:[0-5]\d(?:\s?[AP]M)?)\b/gi) || [];
  return [...new Set(rawMatches.map(normalizeTime).filter(Boolean))].sort(
    (a, b) => toMinutes(a) - toMinutes(b)
  );
}

async function run() {
  const now = new Date();
  const today = formatLocalDate(now);
  const timeLabel = formatLocalTime(now);
  let browser;

  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });

    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 900 },
      locale: 'en-US',
      timezoneId: TIMEZONE
    });

    const page = await context.newPage();
    await page.goto(PROFILE_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(5000);

    const pageTitle = await page.title().catch(() => '');
    const currentUrl = page.url();
    const initialText = await page.innerText('body').catch(() => '');
    const buttonsText = await page
      .locator('button')
      .allInnerTexts()
      .then((arr) => arr.map((t) => t.trim()).filter(Boolean).slice(0, 15))
      .catch(() => []);

    // Intentar tocar el primer botón "Book" o "Reservar"
    const bookButton = page
      .locator('button:has-text("Book"), button:has-text("Reservar"), a:has-text("Book")')
      .first();

    let clickedBook = false;
    if (await bookButton.isVisible().catch(() => false)) {
      await bookButton.click();
      clickedBook = true;
      await page.waitForTimeout(4500);
    }

    const slotsToday = await extractVisibleSlots(page);

    const output = {
      staffer: 'Joancy',
      salon: 'Believe Beauty Salon',
      date: today,
      updatedAt: now.toISOString(),
      status: 'ok',
      message: '',
      availableSlots: slotsToday,
      slots: slotsToday,
      bookedSlots: [],
      alerts: [],
      days: {
        [today]: {
          availableSlots: slotsToday,
          slots: slotsToday,
          bookedSlots: [],
          alerts: []
        }
      },
      debug: {
        pageTitle,
        currentUrl,
        clickedBook,
        buttonsFound: buttonsText,
        sampleText: initialText.replace(/\s+/g, ' ').slice(0, 300)
      }
    };

    fs.writeFileSync(DATA_FILE, JSON.stringify(output, null, 2));
  } catch (error) {
    fs.writeFileSync(
      DATA_FILE,
      JSON.stringify(
        {
          staffer: 'Joancy',
          salon: 'Believe Beauty Salon',
          date: today,
          updatedAt: now.toISOString(),
          status: 'error',
          message: `Error a las ${timeLabel}: ${error.message}`,
          availableSlots: [],
          slots: [],
          bookedSlots: [],
          alerts: [],
          days: {}
        },
        null,
        2
      )
    );
  } finally {
    if (browser) await browser.close();
  }
}

run();
