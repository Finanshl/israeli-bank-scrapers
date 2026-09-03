import { type Page } from 'puppeteer';
import { DOLLAR_CURRENCY } from '../constants';
import { ScraperProgressTypes } from '../definitions';
import { getDebug } from '../helpers/debug';
import { clickButton, fillInput } from '../helpers/elements-interactions';
import { waitForUrl } from '../helpers/navigation';
import { waitUntil } from '../helpers/waiting';
import { type TransactionsAccount, type Security } from '../transactions';
import { BaseScraperWithBrowser, LoginResults, type PossibleLoginResults } from './base-scraper-with-browser';
// @ts-ignore - puppeteer-extra doesn't have types
import puppeteerExtra from 'puppeteer-extra';
// @ts-ignore - puppeteer-extra-plugin-stealth doesn't have types
import StealthPlugin from 'puppeteer-extra-plugin-stealth';

const debug = getDebug('etrade');

const OTP_PAGE_URL = /\/etx\/pxy\/login\/(?:sendotpcode|verifyotpcode|step-up)(?:[/?#]|$)/i;
const ACCOUNTS_PAGE_URL = /\/etx\/hw\/(?:accounts|v2\/accountshome)(?:[/?#]|$)/i;
const MAX_OTP_ATTEMPTS = 2;
const LOGIN_SPINNER_SELECTOR = '[data-test-id="fullscreen-spinner"]';
const LOGIN_ERROR_SELECTOR =
  '[role="alert"], [aria-live="assertive"], .error, .alert, [id*="error" i], [class*="error" i]';

const stealthPlugin = StealthPlugin();
stealthPlugin.enabledEvasions.delete('user-agent-override');
puppeteerExtra.use(stealthPlugin);

// Helper function to round to 2 decimal places
function roundToTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

function getPossibleLoginResults(baseUrl: string) {
  const urls: PossibleLoginResults = {};
  urls[LoginResults.Success] = [
    `${baseUrl}/etx/hw/accounts`,
    `${baseUrl}/etx/hw/v2/accountshome`,
    /\/etx\/hw\/accounts/i,
    /\/etx\/hw\/v2\/accountshome/i,
  ];
  urls[LoginResults.InvalidPassword] = [
    `${baseUrl}/etx/pxy/login?error=true`,
    /error=true/i,
    async options => Boolean(options?.page && (await hasInvalidCredentialsError(options.page))),
  ];
  return urls;
}

function createLoginFields(credentials: ScraperSpecificCredentials) {
  return [
    { selector: '#USER', value: credentials.username },
    { selector: '#password', value: credentials.password },
  ];
}

async function getVisibleLoginMessages(page: Page): Promise<string[]> {
  return page.evaluate(errorSelectors => {
    return Array.from(document.querySelectorAll<HTMLElement>(errorSelectors))
      .filter(element => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden';
      })
      .map(element => element.innerText.trim())
      .filter(message => message && message !== 'section content is loading.');
  }, LOGIN_ERROR_SELECTOR);
}

async function hasInvalidCredentialsError(page: Page): Promise<boolean> {
  const messages = await getVisibleLoginMessages(page);
  return messages.some(message =>
    /(?:user id|password).*(?:incorrect|invalid)|(?:incorrect|invalid).*(?:user id|password)/i.test(message),
  );
}

async function waitForLoginOutcome(page: Page, initialUrl: string): Promise<'navigation' | 'error' | 'complete'> {
  let spinnerWasVisible = false;

  return waitUntil(
    async () => {
      if (page.url() !== initialUrl) {
        return 'navigation' as const;
      }

      const [spinnerVisible, messages] = await Promise.all([
        page
          .$eval(LOGIN_SPINNER_SELECTOR, element => {
            const style = window.getComputedStyle(element);
            return style.display !== 'none' && style.visibility !== 'hidden';
          })
          .catch(() => false),
        getVisibleLoginMessages(page),
      ]);
      spinnerWasVisible ||= spinnerVisible;

      if (messages.length) {
        return 'error' as const;
      }

      return spinnerWasVisible && !spinnerVisible ? ('complete' as const) : false;
    },
    `waiting for E-Trade login outcome from ${initialUrl}`,
    150000,
    500,
  );
}

async function populateDeviceToken(page: Page) {
  const tokenLength = await page.evaluate(() => {
    const tokenInput = document.querySelector<HTMLInputElement>('input[name="DeviceTokenFSO"]');
    const devicePrint = (window as any).jQuery?.plugins?.util?.cyota?.DevicePrint;

    if (!tokenInput || typeof devicePrint?.createDevicePrint !== 'function') {
      return 0;
    }

    tokenInput.value ||= String(devicePrint.createDevicePrint());
    return tokenInput.value.length;
  });

  if (!tokenLength) {
    throw new Error('E-Trade device fingerprint could not be generated');
  }

  debug('Generated E-Trade device fingerprint (%d characters)', tokenLength);
}

async function logLoginFailure(page: Page) {
  const details = await page
    .evaluate(() => {
      return {
        title: document.title,
        url: window.location.href,
      };
    })
    .catch(() => ({ title: 'unavailable', url: page.url() }));
  const messages = await getVisibleLoginMessages(page).catch(() => []);

  debug('Login remained on the page. Title: %s; URL: %s; visible messages: %O', details.title, details.url, messages);
}

async function handleTwoFactor(page: Page, isHeadless: boolean, otpCodeRetriever?: () => Promise<string>) {
  debug('Checking for 2FA screen');

  try {
    // Check if we're on a 2FA page by looking at the URL
    const currentUrl = page.url();
    debug('Current URL after redirect: %s', currentUrl);

    const is2FAPage = OTP_PAGE_URL.test(currentUrl);

    if (is2FAPage) {
      if (otpCodeRetriever) {
        debug('2FA screen detected - requesting and entering OTP code');
        await page.waitForSelector('#send-otp-btn', { visible: true });
        await clickButton(page, '#send-otp-btn');

        for (let attempt = 1; attempt <= MAX_OTP_ATTEMPTS; attempt++) {
          await page.waitForSelector('#otp', { visible: true });
          await fillInput(page, '#otp', await otpCodeRetriever());
          await page.click('#Yes');
          await page.keyboard.press('Enter');

          const verificationResult = await waitUntil(
            async () => {
              if (ACCOUNTS_PAGE_URL.test(page.url())) {
                return 'success';
              }
              const errorIsVisible = await page
                .$eval('#label-error-otp', element => {
                  const style = window.getComputedStyle(element);
                  return style.display !== 'none' && style.visibility !== 'hidden';
                })
                .catch(() => false);
              return errorIsVisible ? 'invalid' : false;
            },
            'waiting for OTP verification',
            30000,
          );

          if (verificationResult === 'success') {
            break;
          }

          if (attempt === MAX_OTP_ATTEMPTS) {
            throw new Error('OTP verification failed after maximum retry attempts');
          }

          debug('OTP verification failed - requesting a new code');
          await page.waitForSelector('#resend-otp-btn', { visible: true });
          await clickButton(page, '#resend-otp-btn');
        }
      } else if (isHeadless) {
        debug('2FA screen detected in headless mode - cannot proceed without user interaction');
        throw new Error('2FA required - cannot complete in headless mode. Please run with showBrowser: true');
      }

      if (!otpCodeRetriever) {
        debug('2FA screen detected - waiting for user to complete 2FA');
        debug('User has 2 minutes to send and enter the code');
      }

      await waitForUrl(page, ACCOUNTS_PAGE_URL, 120000);
      debug('2FA completed successfully - redirected to accounts page');
    } else {
      debug('No 2FA screen detected, proceeding normally');
    }
  } catch (error) {
    debug('Error handling 2FA: %s', error);
    throw error;
  }
}

async function scrapeAccountData(page: Page, accountName: string, accountSymbol: string, accountNumber: string) {
  debug('Scraping data for account: %s (%s)', accountName, accountSymbol);

  // Click "View All" button to see all holdings
  debug('Looking for View All button');
  const viewAllButton = await page.evaluateHandle(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    return buttons.find(btn => btn.textContent?.includes('View All')) || null;
  });

  const buttonExists = await page.evaluate(btn => btn !== null, viewAllButton);
  if (buttonExists) {
    debug('Clicking View All button');
    await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('button'));
      const viewAllBtn = buttons.find(btn => btn.textContent?.includes('View All'));
      if (viewAllBtn) {
        viewAllBtn.click();
      }
    });
    // Wait for the expanded table to load
    await new Promise(resolve => setTimeout(resolve, 2000));
  }

  // Extract holdings data from the table
  const holdingsData = await page.evaluate(() => {
    const holdings: Array<{
      dateAcquired: string;
      benefitType: string;
      sellableQty: number;
      expectedGainLoss: number;
      capitalGainsStatus: string;
      costBasisPerShare: number;
      estMarketValue: number;
    }> = [];

    // Find all table rows in the tbody
    const rows = document.querySelectorAll('.spTable tbody tr.spTableRow');

    rows.forEach(row => {
      try {
        const cells = row.querySelectorAll('td');
        if (cells.length < 8) return; // Skip if not enough columns

        // Extract data from each cell
        const dateAcquired = cells[1]?.textContent?.trim() || '';
        const benefitType = cells[2]?.textContent?.trim() || '';
        const sellableQtyText = cells[3]?.textContent?.trim() || '0';
        const sellableQty = parseInt(sellableQtyText, 10);

        // Extract Expected Gain/Loss (remove +/- and $, convert to number)
        const expectedGainLossText = cells[4]?.textContent?.trim() || '+$0.00';
        const expectedGainLossMatch = expectedGainLossText.match(/([+-])?\$([0-9,]+\.\d{2})/);
        const expectedGainLoss = expectedGainLossMatch
          ? parseFloat((expectedGainLossMatch[1] === '-' ? '-' : '') + expectedGainLossMatch[2].replace(/,/g, ''))
          : 0;

        const capitalGainsStatus = cells[5]?.textContent?.trim() || '';

        // Extract Cost Basis (per share)
        const costBasisText = cells[6]?.textContent?.trim() || '$0.00';
        const costBasisMatch = costBasisText.match(/\$([0-9,]+\.\d{2})/);
        const costBasisPerShare = costBasisMatch ? parseFloat(costBasisMatch[1].replace(/,/g, '')) : 0;

        // Extract Est. Market Value
        const estMarketValueText = cells[7]?.textContent?.trim() || '$0.00';
        const estMarketValueMatch = estMarketValueText.match(/\$([0-9,]+\.\d{2})/);
        const estMarketValue = estMarketValueMatch ? parseFloat(estMarketValueMatch[1].replace(/,/g, '')) : 0;

        holdings.push({
          dateAcquired,
          benefitType,
          sellableQty,
          expectedGainLoss,
          capitalGainsStatus,
          costBasisPerShare,
          estMarketValue,
        });
      } catch (e) {
        // Skip rows that can't be parsed
      }
    });

    return holdings;
  });

  debug('Found %d holdings in table', holdingsData.length);

  // Calculate total market value by summing individual holding values
  const totalMarketValue = holdingsData.reduce((sum, holding) => sum + holding.estMarketValue, 0);
  debug('Total market value (calculated from holdings): %s', totalMarketValue);

  // Calculate total gain/loss from all holdings
  const totalExpectedGainLoss = holdingsData.reduce((sum, holding) => sum + holding.expectedGainLoss, 0);
  const totalSellableQty = holdingsData.reduce((sum, holding) => sum + holding.sellableQty, 0);

  return {
    accountName,
    accountSymbol,
    accountNumber,
    totalMarketValue,
    totalExpectedGainLoss,
    totalSellableQty,
  };
}

async function fetchAccountData(page: Page) {
  debug('Starting to fetch account data');

  const finalAccounts: TransactionsAccount[] = [];

  try {
    // First, navigate to get the account count from the dropdown
    const initialUrl =
      'https://us.etrade.com/etx/sp/stockplan?accountIndex=0&traxui=tsp_portfolios/#/holdings/byStatus';
    debug('Navigating to initial account to count total accounts');

    try {
      await page.goto(initialUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (error) {
      debug('Initial navigation failed: %s', error);
      throw error;
    }

    // Wait for the dropdown to be visible
    try {
      await page.waitForSelector('.dropdown.text-xs-small', { timeout: 30000 });
    } catch (error) {
      debug('Dropdown element not found');
      throw error;
    }

    // Count the total number of accounts in the dropdown menu
    const accountCount = await page.evaluate(() => {
      const dropdownContainer = document.querySelector('.dropdown.text-xs-small');
      if (!dropdownContainer) {
        return 0;
      }

      const menu = dropdownContainer.querySelector('ul.dropdown-menu');
      if (!menu) {
        return 0;
      }

      const listItems = menu.querySelectorAll('li');
      return listItems.length;
    });

    debug('Found %d accounts in dropdown menu', accountCount);

    if (accountCount === 0) {
      debug('No accounts found in dropdown menu');
      return {
        success: true,
        accounts: finalAccounts,
      };
    }

    // Process each account based on the count
    for (let accountIndex = 0; accountIndex < accountCount; accountIndex++) {
      const stockPlanUrl = `https://us.etrade.com/etx/sp/stockplan?accountIndex=${accountIndex}&traxui=tsp_portfolios/#/holdings/byStatus`;
      debug('Processing account index %d of %d', accountIndex + 1, accountCount);

      // Skip navigation for the first account since we're already there
      if (accountIndex !== 0) {
        try {
          await page.goto(stockPlanUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
        } catch (error) {
          debug('Navigation failed for accountIndex %d: %s', accountIndex, error);
          continue;
        }
      }

      // Wait for both the table and dropdown to be visible
      try {
        await page.waitForSelector('.spTable', { timeout: 30000 });
        await page.waitForSelector('.dropdown-toggle', { timeout: 30000 });
      } catch (error) {
        debug('Required selectors not found for accountIndex %d', accountIndex);
        continue;
      }

      // Wait for dynamic content to load
      await new Promise(resolve => setTimeout(resolve, 3000));

      // Extract current account information from dropdown with detailed debugging
      const accountExtraction = await page.evaluate(() => {
        // Find all dropdown-toggle elements
        const allDropdowns = Array.from(document.querySelectorAll('.dropdown-toggle'));

        if (allDropdowns.length === 0) {
          return {
            success: false,
            error: 'No dropdown buttons found with selector .dropdown-toggle',
          };
        }

        // Find the dropdown that contains the account info (matches the pattern with parentheses)
        let dropdownButton: HTMLElement | null = null;
        for (const dropdown of allDropdowns) {
          const text = dropdown.textContent?.trim() || '';
          if (text.match(/^(.+?)\s*\(([A-Z0-9]+)\)/)) {
            dropdownButton = dropdown as HTMLElement;
            break;
          }
        }

        if (!dropdownButton) {
          // Return all dropdown-toggle elements for inspection
          return {
            success: false,
            error: 'No dropdown matched the account pattern',
            allDropdownElements: allDropdowns.map(el => ({
              text: el.textContent?.trim(),
              className: el.className,
            })),
            regexPattern: '^(.+?)\\s*\\(([A-Z0-9]+)\\)',
          };
        }

        const buttonText = dropdownButton.textContent?.trim() || '';
        const accountMatch = buttonText.match(/^(.+?)\s*\(([A-Z0-9]+)\)\s*-?(\d+)/);

        if (!accountMatch) {
          return {
            success: false,
            error: 'Regex failed to match even though initial check passed',
            buttonText: buttonText,
          };
        }

        return {
          success: true,
          name: accountMatch[1].trim(),
          symbol: accountMatch[2],
          accountNumber: accountMatch[3],
          text: buttonText,
        };
      });

      if (!accountExtraction.success) {
        debug('Account extraction failed at accountIndex %d: %s', accountIndex, accountExtraction.error);
        debug('Extraction details: %O', accountExtraction);
        continue;
      }

      const accountInfo = accountExtraction as {
        success: true;
        name: string;
        symbol: string;
        accountNumber: string;
        text: string;
      };

      debug('Found account at index %d: %s (%s)', accountIndex, accountInfo.name, accountInfo.symbol);

      try {
        const accountData = await scrapeAccountData(
          page,
          accountInfo.name,
          accountInfo.symbol,
          accountInfo.accountNumber,
        );

        if (accountData.totalMarketValue > 0) {
          // Calculate change percentage
          const costBasis = accountData.totalMarketValue - accountData.totalExpectedGainLoss;
          const changePercentage = costBasis > 0 ? (accountData.totalExpectedGainLoss / costBasis) * 100 : 0;

          const security: Security = {
            name: accountInfo.name,
            symbol: accountInfo.symbol,
            volume: accountData.totalSellableQty,
            value: roundToTwoDecimals(accountData.totalMarketValue),
            currency: DOLLAR_CURRENCY,
            changePercentage: roundToTwoDecimals(changePercentage),
            profitLoss: roundToTwoDecimals(accountData.totalExpectedGainLoss),
          };

          finalAccounts.push({
            accountNumber: accountInfo.accountNumber,
            balance: roundToTwoDecimals(accountData.totalMarketValue),
            currency: DOLLAR_CURRENCY,
            txns: [],
            savingsAccount: true,
            securities: [security],
          });

          debug('Added account %s with balance %s', accountInfo.symbol, accountData.totalMarketValue);
        }
      } catch (error) {
        debug('Error processing account %s at index %d: %s', accountInfo.symbol, accountIndex, error);
      }
    }

    debug('Successfully fetched %d accounts', finalAccounts.length);
  } catch (error) {
    debug('Error fetching account data: %s', error);
    throw error;
  }

  return {
    success: true,
    accounts: finalAccounts,
  };
}

type ScraperSpecificCredentials = { username: string; password: string; otpCodeRetriever?: () => Promise<string> };

class ETradeScraper extends BaseScraperWithBrowser<ScraperSpecificCredentials> {
  get baseUrl() {
    return 'https://us.etrade.com';
  }

  async initialize() {
    this.emitProgress(ScraperProgressTypes.Initializing);

    const { timeout, args, executablePath, showBrowser } = this.options as any;
    const isCI = !process.env.DISPLAY && process.platform === 'linux';
    const headless = isCI ? true : !showBrowser;
    const requiredArgs = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];

    debug(`launch a stealth browser with headless mode = ${headless}`);
    const browser = await puppeteerExtra.launch({
      env: this.options.verbose ? { DEBUG: '*', ...process.env } : undefined,
      headless,
      executablePath,
      args: args ? [...requiredArgs, ...args] : requiredArgs,
      timeout,
    });

    this.page = await browser.newPage();
    (this as any).cleanups.push(async () => {
      debug('closing the stealth browser');
      await browser.close();
    });

    await this.page.setCacheEnabled(false);

    if (this.options.defaultTimeout) {
      this.page.setDefaultTimeout(this.options.defaultTimeout);
    }

    if (this.options.preparePage) {
      debug("execute 'preparePage' interceptor provided in options");
      await this.options.preparePage(this.page);
    }

    const viewport = this.options.viewportSize ?? { width: 1024, height: 768 };
    debug(`set viewport to width ${viewport.width}, height ${viewport.height}`);
    await this.page.setViewport(viewport);
    debug('using launched browser user agent: %s', await browser.userAgent());
    this.page.on('requestfailed', request => {
      debug('Request failed: %s %s', request.failure()?.errorText, request.url());
    });
    this.page.on('response', response => {
      const request = response.request();
      if (request.method() === 'POST' && request.url().includes('/etx/pxy/login')) {
        debug('Login response: %d %s', response.status(), response.url());
      }
    });
  }

  getLoginOptions(credentials: ScraperSpecificCredentials) {
    let loginInitialUrl: string | undefined;

    return {
      loginUrl: `${this.baseUrl}/etx/pxy/login`,
      fields: createLoginFields(credentials),
      checkReadiness: async () => {
        await this.page.waitForSelector('#mfaLogonButton', { visible: true });
      },
      preAction: async () => {
        await populateDeviceToken(this.page);
      },
      submitButtonSelector: async () => {
        loginInitialUrl = this.page.url();
        await this.page.click('#mfaLogonButton');
      },
      postAction: async () => {
        if (!loginInitialUrl) {
          throw new Error('E-Trade login state was not captured before submission');
        }

        let outcome: 'navigation' | 'error' | 'complete';
        try {
          outcome = await waitForLoginOutcome(this.page, loginInitialUrl);
        } catch (error) {
          await logLoginFailure(this.page);
          throw error;
        }
        debug('E-Trade login outcome: %s', outcome);

        if (outcome !== 'navigation') {
          await logLoginFailure(this.page);
          return;
        }

        debug('Login navigation detected: %s', this.page.url());
        const isHeadless = !(this.options as any).showBrowser;
        await handleTwoFactor(this.page, isHeadless, credentials.otpCodeRetriever);
      },
      possibleResults: getPossibleLoginResults(this.baseUrl),
      waitUntil: 'domcontentloaded' as const,
    };
  }

  async fetchData() {
    return fetchAccountData(this.page);
  }
}

export default ETradeScraper;
