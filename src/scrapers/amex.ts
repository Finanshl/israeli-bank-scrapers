import IsracardAmexBaseScraper from './base-isracard-amex';
import { ScraperProgressTypes } from '../definitions';
import { getDebug } from '../helpers/debug';
import { type ScraperOptions } from './interface';
// @ts-ignore - puppeteer-extra doesn't have types
import puppeteerExtra from 'puppeteer-extra';
// @ts-ignore - puppeteer-extra-plugin-stealth doesn't have types
import StealthPlugin from 'puppeteer-extra-plugin-stealth';

const BASE_URL = 'https://he.americanexpress.co.il';
const COMPANY_CODE = '77';
const debug = getDebug('amex');

const stealthPlugin = StealthPlugin();
stealthPlugin.enabledEvasions.delete('user-agent-override');
puppeteerExtra.use(stealthPlugin);

class AmexScraper extends IsracardAmexBaseScraper {
  constructor(options: ScraperOptions) {
    super(options, BASE_URL, COMPANY_CODE);
  }

  async initialize() {
    this.emitProgress(ScraperProgressTypes.Initializing);

    const { timeout, args, executablePath, showBrowser } = this.options as any;
    const isCI = !process.env.DISPLAY && process.platform === 'linux';
    const headless = isCI ? true : !showBrowser;
    const requiredArgs = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];

    debug(`launch a stealth browser with headless mode = ${headless}`);
    const browser = await puppeteerExtra.launch({
      headless,
      executablePath,
      args: args ? [...requiredArgs, ...args] : requiredArgs,
      timeout,
    });

    this.page = (await browser.newPage()) as any;
    (this as any).cleanups = (this as any).cleanups || [];
    (this as any).cleanups.push(async () => {
      debug('closing the stealth browser');
      await browser.close();
    });

    if (this.options.defaultTimeout) {
      this.page.setDefaultTimeout(this.options.defaultTimeout);
    }

    if (this.options.preparePage) {
      await this.options.preparePage(this.page);
    }

    await this.page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    );
  }
}

export default AmexScraper;
