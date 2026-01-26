import express from "express";
import dotenv from "dotenv";

import puppeteer from "puppeteer-core";
import chromium from "@sparticuz/chromium";

dotenv.config();

const app = express();
app.use(express.json());

const URL = "https://www.bnm.gov.my/banking-islamic-banking";
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === "production";

/* ================= API ================= */

app.post("/scrape/bnm", async (req, res) => {
  let browser;

  try {
    console.log("ENV:", process.env.NODE_ENV);

    /* ===== Launch Browser ===== */

    if (IS_PROD) {
      console.log("PROD: Serverless Chromium");

      browser = await puppeteer.launch({
        args: chromium.args,
        defaultViewport: chromium.defaultViewport,
        executablePath: await chromium.executablePath(),
        headless: chromium.headless,
      });
    } else {
      console.log("DEV: Local Chrome");

      const puppeteerLocal = await import("puppeteer");

      browser = await puppeteerLocal.default.launch({
        headless: false,
        defaultViewport: null,
      });
    }

    const page = await browser.newPage();

    console.log("Navigating...");
    await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });

    console.log("Interacting...");
    await page.waitForSelector('select[name="filta_length"]', { timeout: 60000 });
    await page.select('select[name="filta_length"]', "100");
    await sleep(1500);

    console.log("Scraping...");
    let results = [];
    let pageNum = 1;

    while (true) {
      console.log("Page", pageNum);

      const pageData = await page.$$eval('a[href^="/documents/"]', els =>
        els.map(el => ({
          title: el.innerText.trim(),
          url: "https://www.bnm.gov.my" + el.getAttribute("href"),
        }))
      );

      results.push(...pageData);

      const nextBtn = await page.$(
        `a.paginate_button[data-dt-idx="${pageNum + 1}"]`
      );

      if (!nextBtn) break;

      await nextBtn.click();
      await sleep(1500);
      pageNum++;
    }

    res.json({ success: true, count: results.length, data: results });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    if (browser) await browser.close();
  }
});

app.post("/fetch", async (req, res) => {
  const { url } = req.body;
  if (!url) {
    return res.status(400).json({ success: false, error: "URL is required" });
  }

  let browser;

  try {
    console.log("Fetching URL:", url);

    if (IS_PROD) {
      browser = await puppeteer.launch({
        args: chromium.args,
        defaultViewport: chromium.defaultViewport,
        executablePath: await chromium.executablePath(),
        headless: chromium.headless,
      });
    } else {
      const puppeteerLocal = await import("puppeteer");
      browser = await puppeteerLocal.default.launch({
        headless: true,
        defaultViewport: null,
      });
    }

    const page = await browser.newPage();

    // Set a realistic User-Agent to bypass potential blocks
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    );

    const response = await page.goto(url, {
      waitUntil: "networkidle0",
      timeout: 60000,
    });

    if (!response || !response.ok()) {
      throw new Error(
        `Failed to fetch: ${response ? response.status() : "No response"}`
      );
    }

    const contentType = response.headers()["content-type"];
    const buffer = await response.buffer();

    res.set("Content-Type", contentType || "application/pdf");
    res.send(buffer);
  } catch (err) {
    console.error("Fetch Error:", err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    if (browser) await browser.close();
  }
});


/* ================= START SERVER (DEV ONLY) ================= */

if (!IS_PROD) {
  app.listen(PORT, () => {
    console.log(`DEV API running at http://localhost:${PORT}`);
  });
}

/* ================= UTILS ================= */

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/* ================= EXPORT FOR VERCEL ================= */

export default app;
