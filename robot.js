const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const PROFILE_URL =
  'https://booksy.com/en-us/432840_believe-beauty-salon_hair-salon_107079_coto-laurel/staffer/1764620';
const DATA_FILE = path.join(__dirname, 'horarios.json');
const TIMEZONE = 'America/Puerto_Rico';
const MAX_DAYS_TO_SCAN = 14; // Cantidad máxima de días visibles a revisar por ciclo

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

function addDays(dateStr, offset) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offset));
  return dt.toISOString().slice(0, 10);
}

function formatShortDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.toLocaleDateString('es-PR', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short'
  });
}

function loadPreviousData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (!parsed.days) parsed.days = {};
      return parsed;
    }
  } catch (_) {}
  return {
    staffer: 'Joancy',
    salon: 'Believe Beauty Salon',
    date: formatLocalDate(new Date()),
    updatedAt: null,
    status: 'ok',
    message: '',
    availableSlots: [],
    slots: [],
    bookedSlots: [],
    alerts: [],
    days: {}
  };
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
  const prev = loadPreviousData();

  // Conservamos días actuales y futuros; limpiamos días pasados
  const daysData = {};
  for (const [dateKey, val] of Object.entries(prev.days || {})) {
    if (dateKey >= today) {
      daysData[dateKey] = {
        availableSlots: val.availableSlots || val.slots || [],
        slots: val.availableSlots || val.slots || [],
        bookedSlots: val.bookedSlots || [],
        alerts: val.alerts || []
      };
    }
  }

  let globalAlerts = Array.isArray(prev.alerts) ? [...prev.alerts] : [];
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

    // Detectar bloqueo anti-bot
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

    // Abrir el calendario tocando el primer botón "Book" o "Reservar"
    const bookButton = page
      .locator('button:has-text("Book"), button:has-text("Reservar"), a:has-text("Book")')
      .first();

    if (await bookButton.isVisible().catch(() => false)) {
      await bookButton.click();
      await page.waitForTimeout(4500);
    }

    // Buscar botones de días en el calendario de Booksy
    const dayButtons = page.locator(
      '[data-testid*="day"], [class*="calendar"] button, [class*="date"] button, [role="gridcell"] button'
    );
    const totalButtons = await dayButtons.count().catch(() => 0);

    const scannedByDate = {};
    let scannedCount = 0;

    if (totalButtons > 0) {
      for (let i = 0; i < totalButtons && scannedCount < MAX_DAYS_TO_SCAN; i++) {
        const btn = dayButtons.nth(i);
        const visible = await btn.isVisible().catch(() => false);
        const disabled = await btn.isDisabled().catch(() => true);
        if (!visible || disabled) continue;

        const label = ((await btn.innerText().catch(() => '')) || '').trim();
        // Solo botones que contengan un número de día (1 a 31)
        const dayMatch = label.match(/\b([1-9]|[12]\d|3[01])\b/);
        if (!dayMatch) continue;

        await btn.click().catch(() => {});
        await page.waitForTimeout(1200);

        const dateKey = addDays(today, scannedCount);
        const slots = await extractVisibleSlots(page);
        scannedByDate[dateKey] = slots;
        scannedCount++;
      }
    }

    // Si no encontró botones de calendario, al menos lee la pantalla actual como hoy
    if (scannedCount === 0) {
      scannedByDate[today] = await extractVisibleSlots(page);
    }

    const totalSlotsFound = Object.values(scannedByDate).reduce(
      (sum, arr) => sum + arr.length,
      0
    );

    // Si no se leyó ninguna hora en ningún día y antes sí había datos, conservamos lo anterior
    const hadPreviousData = Object.values(daysData).some(
      (d) => (d.availableSlots || []).length > 0
    );
    if (totalSlotsFound === 0 && hadPreviousData) {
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

    // Comparar cada día escaneado contra su estado anterior
    for (const [dateKey, currentSlots] of Object.entries(scannedByDate)) {
      const prevDay = daysData[dateKey] || {
        availableSlots: [],
        bookedSlots: [],
        alerts: []
      };
      const prevSlots = prevDay.availableSlots || [];
      let dayBooked = [...(prevDay.bookedSlots || [])];
      let dayAlerts = [...(prevDay.alerts || [])];
      const shortDate = formatShortDate(dateKey);

      if (prevSlots.length > 0) {
        const disappeared = prevSlots.filter((t) => !currentSlots.includes(t));
        const reappeared = currentSlots.filter((t) => !prevSlots.includes(t));

        for (const slot of disappeared) {
          if (!dayBooked.includes(slot)) dayBooked.push(slot);
          const alertObj = {
            type: 'booked',
            date: dateKey,
            slot,
            time: timeLabel,
            timestamp: now.toISOString(),
            text: `Posible cita (${shortDate}): el horario de las ${slot} ya no está disponible.`
          };
          dayAlerts.unshift(alertObj);
          globalAlerts.unshift(alertObj);
        }

        for (const slot of reappeared) {
          dayBooked = dayBooked.filter((s) => s !== slot);
          const alertObj = {
            type: 'freed',
            date: dateKey,
            slot,
            time: timeLabel,
            timestamp: now.toISOString(),
            text: `Horario liberado (${shortDate}): volvió a estar disponible las ${slot}.`
          };
          dayAlerts.unshift(alertObj);
          globalAlerts.unshift(alertObj);
        }
      }

      daysData[dateKey] = {
        availableSlots: currentSlots,
        slots: currentSlots,
        bookedSlots: dayBooked.sort((a, b) => toMinutes(a) - toMinutes(b)),
        alerts: dayAlerts.slice(0, 20)
      };
    }

    globalAlerts = globalAlerts.slice(0, 40);
    const todayData = daysData[today] || { availableSlots: [], bookedSlots: [] };

    const output = {
      staffer: 'Joancy',
      salon: 'Believe Beauty Salon',
      date: today,
      updatedAt: now.toISOString(),
      status: 'ok',
      message: '',
      availableSlots: todayData.availableSlots,
      slots: todayData.availableSlots,
      bookedSlots: todayData.bookedSlots,
      alerts: globalAlerts,
      days: daysData
    };

    fs.writeFileSync(DATA_FILE, JSON.stringify(output, null, 2));
    console.log(
      `Revisión completada: ${Object.keys(scannedByDate).length} días revisados, ${totalSlotsFound} horarios libres en total.`
    );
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
