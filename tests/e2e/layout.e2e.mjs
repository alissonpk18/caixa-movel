import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const current = process.env.PDV_URL || "http://localhost:8899";
const before = process.env.PDV_BEFORE_URL;
const captures = process.env.PDV_SCREENSHOTS;
const app = (base) => new URL("/pdv-mobile.html", base).href;
const appOrigins = new Set([current, before].filter(Boolean).map(url => new URL(url).origin));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const context = await browser.newContext({ serviceWorkers: "block", reducedMotion: "reduce" });
await context.route("**/*", route => {
  const url = new URL(route.request().url());
  if (!appOrigins.has(url.origin)) return route.abort();
  if (url.pathname.endsWith("/js/config.js")) {
    return route.fulfill({
      contentType: "application/javascript",
      body: 'const CLOUD_CONFIG = { url: "", anonKey: "" };'
    });
  }
  return route.continue();
});
const page = await context.newPage();
const errors = [];
page.on("pageerror", error => errors.push(error.message));

async function checkout(base, role) {
  await page.goto(app(base));
  await page.fill("#loginUser", role);
  await page.fill("#loginPass", "1234");
  await page.click("#loginBtn");
  if (role === "gerente") await page.click("#goCaixaBtn");
  await page.waitForSelector("#operador.is-active");
}

async function capture(name) {
  if (captures) await page.screenshot({ path: join(captures, name + ".png") });
}

async function testLayout(width, height) {
  const geometry = await page.evaluate(() => {
    const bounds = id => document.getElementById(id).getBoundingClientRect();
    const fits = (id) => {
      const { left, right, top, bottom } = bounds(id);
      return left >= -1 && right <= innerWidth+1 && top >= -1 && bottom <= innerHeight+1;
    };
    const toolTargets = [...document.querySelectorAll("#operador button, #operador input")]
      .filter(node => node.offsetWidth && !node.closest(".cart"))
      .every(node => node.offsetWidth >= 44 && node.offsetHeight >= 44);
    return {
      width: document.documentElement.scrollWidth,
      innerWidth,
      fits: ["prodSearch2", "openScanBtn", "cartScroll", "cancelBtn", "finalizeBtn"].every(fits),
      separated: bounds("cartScroll").bottom <= document.querySelector(".checkout").getBoundingClientRect().top,
      toolTargets
    };
  });
  assert.equal(geometry.width, geometry.innerWidth, `rolagem horizontal em ${width}×${height}`);
  assert.ok(geometry.fits && geometry.separated && geometry.toolTargets, JSON.stringify({width, height, ...geometry}));
}

try {
  if (captures) await mkdir(captures, { recursive: true });
  if (before) {
    for (const width of [390, 1366]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await checkout(before, "gerente");
      await capture(`antes-${width}`);
      await page.click("#logoutOp");
    }
  }

  const viewports = [[320,568],[360,640],[390,844],[568,320],[768,1024],[1024,768],[1366,900],[1920,1080]];
  await page.setViewportSize({ width: 390, height: 844 });
  await checkout(current, "gerente");
  assert.ok(await page.isVisible("#restockBtn"));
  assert.ok(await page.isVisible("#backToGerBtn"));
  assert.ok(await page.isDisabled("#cancelBtn") && await page.isDisabled("#finalizeBtn"));

  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height });
    await testLayout(width, height);
    if ([390, 1366].includes(width)) await capture(`depois-${width}`);
  }

  await page.setViewportSize({ width: 320, height: 568 });
  await page.click("#muteBtn");
  assert.equal(await page.getAttribute("#muteBtn", "aria-pressed"), "true");
  assert.equal(await page.getAttribute("#muteBtn use", "href"), "#pdv-icon-volume-off");
  await page.fill("#prodSearch2", "leite");
  await page.locator(".search-item").first().press("Enter");
  assert.ok(await page.locator(".search-item.in-cart").count());
  assert.match(await page.locator("#statusText").innerText(), /Adicionado/);
  await page.click("#searchClear");
  assert.ok(await page.isHidden("#cartEmpty"));
  assert.ok(await page.isEnabled("#finalizeBtn"));
  const plus = page.getByRole("button", { name: /Aumentar quantidade/ });
  await plus.press("Enter");
  assert.ok(await plus.evaluate(button => button === document.activeElement));
  await page.getByRole("button", { name: /Remover Leite/ }).click();
  await page.click("#confirmNo");
  assert.equal(await page.locator("#cartList .line").count(), 1);
  await page.click("#finalizeBtn");
  await page.fill("#payDiscount", "10");
  assert.match(await page.locator("#payTotal").innerText(), /9,88/);
  await page.fill("#payReceived", "15");
  assert.match(await page.locator("#payChange").innerText(), /5,12/);
  await page.click('#payMethods [data-m="pix"]');
  assert.ok(await page.isEnabled("#payConfirm"));
  assert.ok(await page.isVisible("#pixExternal"));
  await page.click('#payMethods [data-m="cartao"]');
  await page.click('[data-c="debito"]');
  await page.click('#payMethods [data-m="fiado"]');
  assert.ok(await page.isVisible("#fiadoSearch"));
  await page.click('#payMethods [data-m="dinheiro"]');
  assert.ok(await page.isHidden("#pixExternal"));
  await capture("depois-pagamento-320");
  await page.click("#payClose");
  assert.ok(await page.locator("#finalizeBtn").evaluate(button => button === document.activeElement));

  // O estoque usado para o teste de volume vive só na página de teste.
  await page.evaluate(() => {
    const products = Array.from({ length: 36 }, (_, i) => ({
      name: `Produto de teste ${i + 1} com descrição longa`,
      code: `123456789${i}`,
      price: 9.95,
      qty: 50
    }));
    DB.products.push(...products);
    products.forEach(product => addByCode(product.code));
  });
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height });
    await testLayout(width, height);
    const scroll = await page.locator("#cartScroll").evaluate(el => ({
      vertical: el.scrollHeight > el.clientHeight,
      horizontal: el.scrollWidth > el.clientWidth
    }));
    assert.ok(scroll.vertical && !scroll.horizontal, `rolagem do carrinho em ${width}×${height}`);
    assert.ok(await page.isHidden("#cartEmpty"));
  }
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.locator("#cartScroll").evaluate(el => { el.scrollTop = 0; });
  await capture("depois-carrinho-1366");
  await page.click("#cancelBtn");
  await page.click("#confirmYes");
  assert.ok(await page.isVisible("#cartEmpty"));
  assert.ok(await page.isDisabled("#finalizeBtn"));

  await page.click("#cashBtn");
  assert.ok(await page.isVisible("#cashOpenBtn"));
  await page.click("#cashDismiss1");
  await page.click("#restockBtn");
  assert.ok(await page.isVisible("#rs_code"));
  await page.click("#rsClose");
  await page.click("#logoutOp");
  await checkout(current, "caixa");
  assert.ok(await page.isHidden("#backToGerBtn"));
  assert.ok(await page.isVisible("#cashBtn"));
  assert.deepEqual(errors, []);
  console.log("Layout, carrinho, diálogos e acessos verificados em 8 resoluções.");
} finally {
  await browser.close();
}
