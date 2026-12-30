const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const PROFILE_URL =
  'https://booksy.com/en-us/432840_believe-beauty-salon_hair-salon_107079_coto-laurel/staffer/1764620';
const DATA_FILE = path.join(__dirname, 'horarios.json');
const TIMEZONE = 'America/Puerto_Rico';
const MAX_DAYS_TO_SCAN = 14;

// Opcional: escribe parte del nombre de un servicio corto (ej. "Manicure").
// Si lo dejas vacío (""), el robot escogerá automáticamente el primer servicio con botón Book.
const TARGET_SERVICE = '';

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
  return date.toLocaleDateString('en-CA', { timeZone: TIMEZONE }); // YYYY-MM-DD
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

// Lee los botones de horas dentro del modal de reserva (evita leer el horario general del salón)
async function extractModalTimeSlots(container) {
  const candidates = container.locator('button, [role="button"], [class*="slot"], [class*="time"]');
  const texts = await candidates.allInnerTexts().catch(() => []);
  const found = [];

  for (const raw of texts) {
    const line = raw.trim();
    if (/^\d{1,2}:\d{2}(?:\s?[AP]M)?$/i.test(line)) {
      const normalized = normalizeTime(line);
      if (normalized) found.push(normalized);
    }
  }

  return [...new Set(found)].sort((a, b) => toMinutes(a) - toMinutes(b));
}

async function dismissPopups(page) {
  const cookieBtn = page
    .locator(
      'button:has-text("Accept"), button:has-text("Allow"), button:has-text("Aceptar"), button:has-text("Got it")'
    )
    .first();
  if (await cookieBtn.isVisible().catch(() => false)) {
    await cookieBtn.click().catch(() => {});
    await page.waitForTimeout(800);
  }
}

async function clickServiceBookButton(page) {
  // Si el usuario indicó un servicio específico, busca el botón Book en esa misma fila
  if (TARGET_SERVICE.trim()) {
    const row = page
      .locator(`div:has-text("${TARGET_SERVICE}"), li:has-text("${TARGET_SERVICE}")`)
      .filter({ has: page.locator('button:has-text("Book"), button:has-text("Reservar")') })
      .last();

    const specificBtn = row
      .locator('button:has-text("Book"), button:has-text("Reservar")')
      .first();

    if (await specificBtn.isVisible().catch(() => false)) {
      await specificBtn.scrollIntoViewIfNeeded().catch(() => {});
      await specificBtn.click();
      return `Servicio específico: ${TARGET_SERVICE}`;
    }
  }

  // Si no, busca el primer botón "Book" o "Reservar" dentro de la lista de servicios
  const bookButtons = page.locator(
    'button:has-text("Book"), button:has-text("Reservar"), a:has-text("Book")'
  );
  const count = await bookButtons.count().catch(() => 0);

  for (let i = 0; i < count; i++) {
    const btn = bookButtons.nth(i);
    if (!(await btn.isVisible().catch(() => false))) continue;
    const txt = ((await btn.innerText().catch(() => '')) || '').trim();
    // Evita botones largos como "Book with Booksy" del encabezado
    if (txt.length <= 15) {
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      await btn.click();
      return `Botón "${txt}" (#${i + 1})`;
    }
  }

  return null;
}

async function run() {
  const now = new Date();
  const today = formatLocalDate(now);
  const timeLabel = formatLocalTime(now);
  const prev = loadPreviousData();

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
    await page.waitForTimeout(4500);

    await dismissPopups(page);

    const pageTitle = await page.title().catch(() => '');
    const initialText = await page.innerText('body').catch(() => '');
    const blocked = /verify you are human|cloudflare|captcha|access denied/i.test(initialText);

    if (blocked) {
      const updated = {
        ...prev,
        updatedAt: now.toISOString(),
        status: 'warning',
        message: `Booksy pidió verificación a las ${timeLabel}. Se reintentará en el próximo ciclo.`,
        debug: { pageTitle, blocked: true }
      };
      fs.writeFileSync(DATA_FILE, JSON.stringify(updated, null, 2));
      return;
    }

    // Paso clave: abrir la reserva de un servicio para ver los horarios
    const clickedService = await clickServiceBookButton(page);
    await page.waitForTimeout(4500);

    // Detectar si abrió una ventana/modal de reserva o si cargó en la misma página
    const dialog = page.locator('[role="dialog"], [class*="modal"], [class*="booking"]').first();
    const modalVisible = await dialog.isVisible().catch(() => false);
    const scope = modalVisible ? dialog : page;

    // Buscar botones de días dentro del calendario de reserva
    const dayButtons = scope.locator(
      '[data-testid*="day"], [class*="calendar"] button, [class*="date"] button, [role="gridcell"] button, [class*="day"]'
    );
    const totalDayButtons = await dayButtons.count().catch(() => 0);

    const [startYear, startMonth, startDay] = today.split('-').map(Number);
    let cursorYear = startYear;
    let cursorMonth = startMonth;
    let lastDayNum = startDay - 1;

    const scannedByDate = {};
    let scannedCount = 0;

    for (let i = 0; i < totalDayButtons && scannedCount < MAX_DAYS_TO_SCAN; i++) {
      const btn = dayButtons.nth(i);
      const visible = await btn.isVisible().catch(() => false);
      const disabled = await btn.isDisabled().catch(() => false);
      if (!visible || disabled) continue;

      const label = ((await btn.innerText().catch(() => '')) || '').trim();
      // Solo botones cortos que tengan un número de día (1 a 31) y NO sean horas (con ":")
      if (!label || label.length > 12 || label.includes(':')) continue;
      const dayMatch = label.match(/\b([1-9]|[12]\d|3[01])\b/);
      if (!dayMatch) continue;

      const dayNum = parseInt(dayMatch[1], 10);
      if (dayNum < lastDayNum) {
        cursorMonth += 1;
        if (cursorMonth > 12) {
          cursorMonth = 1;
          cursorYear += 1;
        }
      }
      lastDayNum = dayNum;

      const dateKey = `${cursorYear}-${String(cursorMonth).padStart(2, '0')}-${String(
        dayNum
      ).padStart(2, '0')}`;

      if (dateKey < today || scannedByDate[dateKey]) continue;

      await btn.click().catch(() => {});
      await page.waitForTimeout(1200);

      scannedByDate[dateKey] = await extractModalTimeSlots(scope);
      scannedCount++;
    }

    // Si no encontró botones de días, al menos intenta leer las horas visibles ahora mismo
    if (scannedCount === 0) {
      scannedByDate[today] = await extractModalTimeSlots(scope);
    }

    const totalSlotsFound = Object.values(scannedByDate).reduce(
      (sum, arr) => sum + arr.length,
      0
    );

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

      if (prevSlots.length > 0 && currentSlots.length > 0) {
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

    const sampleButtons = await scope
      .locator('button')
      .allInnerTexts()
      .then((arr) => arr.map((t) => t.trim()).filter(Boolean).slice(0, 15))
      .catch(() => []);

    const output = {
      staffer: 'Joancy',
      salon: 'Believe Beauty Salon',
      date: today,
      updatedAt: now.toISOString(),
      status: totalSlotsFound > 0 ? 'ok' : 'warning',
      message:
        totalSlotsFound > 0
          ? ''
          : `Se abrió el perfil a las ${timeLabel}, pero no se detectaron horas libres en pantalla.`,
      availableSlots: todayData.availableSlots,
      slots: todayData.availableSlots,
      bookedSlots: todayData.bookedSlots,
      alerts: globalAlerts,
      days: daysData,
      debug: {
        pageTitle,
        clickedService,
        modalVisible,
        daysScanned: Object.keys(scannedByDate).length,
        totalSlotsFound,
        sampleButtons
      }
    };

    fs.writeFileSync(DATA_FILE, JSON.stringify(output, null, 2));
    console.log(
      `Listo: ${Object.keys(scannedByDate).length} días revisados, ${totalSlotsFound} horarios encontrados.`
    );
  } catch (error) {
    const updated = {
      ...prev,
      updatedAt: now.toISOString(),
      status: 'error',
      message: `Error al revisar a las ${timeLabel}: ${error.message}`
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(updated, null, 2));
    console.error('Error en el robot:', error.message);
  } finally {
    if (browser) await browser.close();
  }
}

run();
