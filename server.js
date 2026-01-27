import express from "express";
import dotenv from "dotenv";
import fetch from "node-fetch";
import fetchCookie from "fetch-cookie";
import { CookieJar } from "tough-cookie";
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

const jar = new CookieJar();
const cookieFetch = fetchCookie(fetch, jar);

app.get("/fetch", async (req, res) => {
  const { url: pdfUrl } = req.query;

  if (!pdfUrl || typeof pdfUrl !== "string") {
    return res.status(400).json({ success: false, error: "URL is required" });
  }

  let browser;
  let page;

  try {
    console.log("ENV:", process.env.NODE_ENV);

    // --- Launch Browser (reuse your existing logic) ---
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

    page = await browser.newPage();

    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    );

    await page.setExtraHTTPHeaders({
      "Accept": "application/pdf,application/xhtml+xml,text/html;q=0.9,*/*;q=0.8",
    });

    // Speed-up: block images/fonts (not required, but helps)
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const type = req.resourceType();
      if (["image", "stylesheet", "font"].includes(type)) req.abort();
      else req.continue();
    });

    // 1) Prime cookies on origin
    const ORIGIN_PRIME = "https://www.bnm.gov.my/";
    console.log("Priming origin:", ORIGIN_PRIME);
    await page.goto(ORIGIN_PRIME, { waitUntil: "domcontentloaded", timeout: 60000 });

    // 2) Try direct navigation to the PDF
    console.log("Navigating to PDF:", pdfUrl);
    const navResp = await page.goto(pdfUrl, { waitUntil: "networkidle2", timeout: 60000 });

    let buffer;
    let statusCode = 0;
    let headers = {};

    if (navResp) {
      statusCode = navResp.status();
      headers = navResp.headers();
      const ctype = headers["content-type"] || "";
      console.log("goto() response:", statusCode, ctype);

      if (navResp.ok() && /application\/pdf/i.test(ctype)) {
        // Some servers stream; give them a tiny tick
        await page.waitForTimeout(50);
        buffer = await navResp.buffer();
        console.log("PDF bytes (goto):", buffer.length);
      } else {
        console.log("goto() not a pdf or not ok; falling back to in-page fetch…");
      }
    } else {
      console.log("goto() returned null (likely Content-Disposition: attachment); falling back to in-page fetch…");
    }

    // 3) If buffer still empty/undefined → in-page fetch with credentials
    if (!buffer || buffer.length === 0) {
      // Helper to do in-page fetch with/without Range
      async function fetchInPage(useRange) {
        return await page.evaluate(async (u, useRange) => {
          const headers = {};
          if (useRange) headers["Range"] = "bytes=0-";

          const res = await fetch(u, {
            method: "GET",
            credentials: "include",
            headers,
            // You can't set Referer header directly; use these hints
            referrer: "https://www.bnm.gov.my/",
            referrerPolicy: "strict-origin-when-cross-origin",
          });

          const meta = {
            ok: res.ok,
            status: res.status,
            statusText: res.statusText,
            headers: Array.from(res.headers.entries()),
          };

          if (!res.ok) {
            const text = await res.text().catch(() => "");
            return { meta, bytes: null, errorText: text || "non-ok response" };
          }

          const ab = await res.arrayBuffer();
          const u8 = new Uint8Array(ab);
          return { meta, bytes: Array.from(u8), errorText: null };
        }, pdfUrl, useRange);
      }

      console.log("In-page fetch WITHOUT Range…");
      const first = await fetchInPage(false);

      console.log("fetch meta:", first.meta);
      if (first.errorText) console.warn("fetch error text (no-range):", first.errorText?.slice(0, 200));

      if (first.bytes && first.bytes.length > 0) {
        buffer = Buffer.from(first.bytes);
        console.log("PDF bytes (in-page, no-range):", buffer.length);
      } else {
        console.log("In-page fetch with Range bytes=0- …");
        const second = await fetchInPage(true);

        console.log("fetch meta:", second.meta);
        if (second.errorText) console.warn("fetch error text (range):", second.errorText?.slice(0, 200));

        if (second.bytes && second.bytes.length > 0) {
          buffer = Buffer.from(second.bytes);
          console.log("PDF bytes (in-page, range):", buffer.length);
        }
      }
    }

    if (!buffer || buffer.length === 0) {
      throw new Error("Empty PDF body after all strategies");
    }

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Length", buffer.length);
    res.send(buffer);
  } catch (err) {
    console.error("Puppeteer PDF Fetch Error:", err);
    res.status(500).json({
      success: false,
      error: err.message || "PDF fetch failed",
    });
  } finally {
    try { if (page) await page.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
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
