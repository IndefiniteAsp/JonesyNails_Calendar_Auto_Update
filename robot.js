const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const PROFILE_URL =
  'https://booksy.com/en-us/432840_believe-beauty-salon_hair-salon_107079_coto-laurel/staffer/1764620';
const DATA_FILE = path.join(__dirname, 'horarios.json');
const TIMEZONE = 'America/Puerto_Rico';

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
  } else {
    if (hour === 0) hour = 12;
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
  return date.toLocaleDateString('en-CA', { timeZone: TIMEZONE }); // YYYY-MM-DD
}

function loadPreviousData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    }
  } catch (_) {}
  return {
    staffer: 'Joancy',
    salon: 'Believe Beauty Salon',
    date: formatLocalDate(new Date()),
    availableSlots: [],
    slots: [],
    bookedSlots: [],
    alerts: [],
    updatedAt: null,
    message: ''
  };
}

async function run() {
  const now = new Date();
  const today = formatLocalDate(now);
  const timeLabel = formatLocalTime(now);
  const prev = loadPreviousData();

  // Si cambió el día, reiniciamos la lista de posibles citas y alertas del día anterior
  const isNewDay = prev.date && prev.date !== today;
  const previousSlots = isNewDay ? [] : (prev.availableSlots || prev.slots || []);
  let bookedSlots = isNewDay ? [] : (prev.bookedSlots || []);
  let alerts = isNewDay ? [] : (prev.alerts || []);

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
    await page.waitForTimeout(4000);

    // Detectar si apareció una pantalla de verificación anti-bot
    const initialText = await page.innerText('body').catch(() => '');
    const blocked = /verify you are human|cloudflare|captcha|access denied/i.test(initialText);

    if (blocked) {
      const updated = {
        ...prev,
        updatedAt: now.toISOString(),
        status: 'warning',
        message: `Booksy pidió verificación a las ${timeLabel}. Se reintentará en el próximo ciclo.`
      };
      fs.writeFileSync(DATA_FILE, JSON.stringify(updated, null, 2));
      console.log('Bloqueo temporal detectado.');
      return;
    }

    // Intentar tocar el primer botón "Book" o "Reservar" para desplegar los horarios
    const bookButton = page
      .locator('button:has-text("Book"), button:has-text("Reservar"), a:has-text("Book")')
      .first();

    if (await bookButton.isVisible().catch(() => false)) {
      await bookButton.click();
      await page.waitForTimeout(4500);
    }

    const bodyText = await page.innerText('body').catch(() => '');
    const rawMatches = bodyText.match(/\b([0-2]?\d:[0-5]\d(?:\s?[AP]M)?)\b/gi) || [];

    const uniqueNormalized = [
      ...new Set(rawMatches.map(normalizeTime).filter(Boolean))
    ].sort((a, b) => toMinutes(a) - toMinutes(b));

    // Si no se leyó ninguna hora y antes sí había, evitamos falsas alarmas
    if (uniqueNormalized.length === 0 && previousSlots.length > 0) {
      const updated = {
        ...prev,
        updatedAt: now.toISOString(),
        status: 'warning',
        message: `No se pudieron leer horarios a las ${timeLabel}. Se conservan los datos anteriores.`
      };
      fs.writeFileSync(DATA_FILE, JSON.stringify(updated, null, 2));
      console.log('No se detectaron horarios en pantalla.');
      return;
    }

    // Comparar horarios anteriores vs actuales
    if (previousSlots.length > 0) {
      const disappeared = previousSlots.filter((t) => !uniqueNormalized.includes(t));
      const reappeared = uniqueNormalized.filter((t) => !previousSlots.includes(t));

      for (const slot of disappeared) {
        if (!bookedSlots.includes(slot)) bookedSlots.push(slot);
        alerts.unshift({
          type: 'booked',
          slot,
          time: timeLabel,
          timestamp: now.toISOString(),
          text: `Posible cita detectada: el horario de las ${slot} ya no está disponible.`
        });
      }

      for (const slot of reappeared) {
        bookedSlots = bookedSlots.filter((s) => s !== slot);
        alerts.unshift({
          type: 'freed',
          slot,
          time: timeLabel,
          timestamp: now.toISOString(),
          text: `Se liberó el horario de las ${slot}.`
        });
      }
    }

    // Mantener solo las últimas 30 alertas
    alerts = alerts.slice(0, 30);

    const output = {
      staffer: 'Joancy',
      salon: 'Believe Beauty Salon',
      date: today,
      updatedAt: now.toISOString(),
      status: 'ok',
      message: '',
      availableSlots: uniqueNormalized,
      slots: uniqueNormalized,
      bookedSlots: bookedSlots.sort((a, b) => toMinutes(a) - toMinutes(b)),
      alerts
    };

    fs.writeFileSync(DATA_FILE, JSON.stringify(output, null, 2));
    console.log(`Revisión completada: ${uniqueNormalized.length} horarios libres.`);
  } catch (error) {
    const updated = {
      ...prev,
      updatedAt: now.toISOString(),
      status: 'error',
      message: `Error al revisar a las ${timeLabel}. Se volverá a intentar automáticamente.`
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(updated, null, 2));
    console.error('Error en el robot:', error.message);
  } finally {
    if (browser) await browser.close();
  }
}

run();