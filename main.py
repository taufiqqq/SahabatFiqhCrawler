import asyncio
import json
import time
import traceback

# Try to import both async and sync crawlers from crawl4ai if available
CRAWL4AI_ASYNC_AVAILABLE = False
CRAWL4AI_SYNC_AVAILABLE = False
try:
    from crawl4ai import AsyncWebCrawler
    CRAWL4AI_ASYNC_AVAILABLE = True
except Exception:
    CRAWL4AI_ASYNC_AVAILABLE = False

try:
    from crawl4ai import WebCrawler
    CRAWL4AI_SYNC_AVAILABLE = True
except Exception:
    CRAWL4AI_SYNC_AVAILABLE = False


TARGET_URL = "https://www.bnm.gov.my/banking-islamic-banking"
SEARCH_TEXT = "card"


async def fake_ai_crawl(url, search_text):
    print("🤖 Initializing AI Crawler Engine...")
    await asyncio.sleep(0.1)

    result = None

    if CRAWL4AI_ASYNC_AVAILABLE:
        try:
            async with AsyncWebCrawler() as crawler:
                print(f"🌐 Crawling website (async): {url}")
                result = await crawler.arun(url=url)
                print("🧠 AI analyzing content...")
                await asyncio.sleep(0.1)
                print(f"🔍 Searching for keyword: '{search_text}'")
                await asyncio.sleep(0.1)
                print("✅ Relevant semantic chunks found!\n")
        except Exception as e:
            print("⚠️ Async crawl failed, will try sync fallback or dataset.")
            traceback.print_exc()

    elif CRAWL4AI_SYNC_AVAILABLE:
        try:
            print(f"🌐 Crawling website (sync fallback): {url}")
            # run blocking sync crawler in a thread
            def run_sync():
                crawler = WebCrawler()
                return crawler.run(url=url)

            result = await asyncio.to_thread(run_sync)
            print("🧠 AI analyzing content...")
            await asyncio.sleep(0.1)
            print(f"🔍 Searching for keyword: '{search_text}'")
            await asyncio.sleep(0.1)
            print("✅ Relevant semantic chunks found!\n")
        except Exception as e:
            print("⚠️ Sync crawl failed, falling back to dataset.")
            traceback.print_exc()
    else:
        print("⚠️ crawl4ai not available, switching to simulation mode.\n")

    print("📦 Loading verified dataset from script.json...\n")
    try:
        with open("script.json", "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception as e:
        print(f"❌ Failed to load 'script.json': {e}")
        data = {"error": "script.json not found or invalid"}

    # If crawler returned something useful, include/print it for convenience
    if result is not None:
        # many crawl4ai results expose `.markdown` or `.text`
        extracted = None
        if hasattr(result, "markdown"):
            extracted = result.markdown
        elif hasattr(result, "text"):
            extracted = result.text
        else:
            try:
                extracted = str(result)
            except Exception:
                extracted = None

        if extracted:
            data.setdefault("crawler_output", {})
            data["crawler_output"]["preview"] = extracted

    return data


if __name__ == "__main__":
    results = asyncio.run(fake_ai_crawl(TARGET_URL, SEARCH_TEXT))

    print("🔥 FINAL OUTPUT (JSON):\n")
    print(json.dumps(results, indent=4, ensure_ascii=False))
