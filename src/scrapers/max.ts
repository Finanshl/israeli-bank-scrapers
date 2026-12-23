import moment, { type Moment } from 'moment';
import { type Page, type PuppeteerLifeCycleEvent } from 'puppeteer';
// @ts-ignore - puppeteer-extra doesn't have types
import puppeteerExtra from 'puppeteer-extra';
// @ts-ignore - puppeteer-extra-plugin-stealth doesn't have types
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { DOLLAR_CURRENCY, EURO_CURRENCY, SHEKEL_CURRENCY } from '../constants';
import { ScraperProgressTypes } from '../definitions';
import { maskHeadlessUserAgent } from '../helpers/browser';
import getAllMonthMoments from '../helpers/dates';
import { getDebug } from '../helpers/debug';
import { clickButton, elementPresentOnPage, waitUntilElementFound } from '../helpers/elements-interactions';
import { fetchGetWithinPage } from '../helpers/fetch';
import { waitForRedirect } from '../helpers/navigation';
import {
  filterOldTransactions,
  fixInstallments,
  sortTransactionsByDate,
  getRawTransaction,
} from '../helpers/transactions';
import { sleep } from '../helpers/waiting';
import { TransactionStatuses, TransactionTypes, type Transaction, type TransactionsAccount } from '../transactions';
import {
  BaseScraperWithBrowser,
  LoginResults,
  type LoginOptions,
  type PossibleLoginResults,
} from './base-scraper-with-browser';
import { type ScraperOptions } from './interface';

// Configure stealth plugin to get past Radware anti-bot detection
const stealthPlugin = StealthPlugin();
stealthPlugin.enabledEvasions.delete('user-agent-override');
puppeteerExtra.use(stealthPlugin);

const debug = getDebug('max');

export interface ScrapedTransaction {
  shortCardNumber: string;
  paymentDate?: string;
  purchaseDate: string;
  actualPaymentAmount: string;
  paymentCurrency: number | null;
  originalCurrency: string;
  originalAmount: number;
  planName: string;
  planTypeId: number;
  comments: string;
  merchantName: string;
  categoryId: number;
  fundsTransferComment?: string;
  fundsTransferReceiverOrTransfer?: string;
  dealData?: {
    arn: string;
  };
}

const BASE_API_ACTIONS_URL = 'https://onlinelcapi.max.co.il';
const BASE_WELCOME_URL = 'https://www.max.co.il';
const HOME_PAGE_DATA_URL = `${BASE_WELCOME_URL}/api/registered/getHomePageData`;

const LOGIN_URL = `${BASE_WELCOME_URL}/login`;
const PASSWORD_EXPIRED_URL = `${BASE_WELCOME_URL}/renew-password`;
const SUCCESS_URL = `${BASE_WELCOME_URL}/homepage/personal`;
const PERSONAL_AREA_SELECTOR = '.personal-area > a.go-to-personal-area';
// Max may land on the ReturnURL (/homepage?...) instead of SUCCESS_URL
const LOGGED_IN_URL_REGEX = /^https:\/\/www\.max\.co\.il\/homepage([/?]|$)/i;

enum MaxPlanName {
  Normal = 'רגילה',
  ImmediateCharge = 'חיוב עסקות מיידי',
  InternetShopping = 'אינטרנט/חו"ל',
  Installments = 'תשלומים',
  MonthlyCharge = 'חיוב חודשי',
  OneMonthPostponed = 'דחוי חודש',
  MonthlyPostponed = 'דחוי לחיוב החודשי',
  MonthlyPayment = 'תשלום חודשי',
  FuturePurchaseFinancing = 'מימון לרכישה עתידית',
  MonthlyPostponedInstallments = 'דחוי חודש תשלומים',
  ThirtyDaysPlus = 'עסקת 30 פלוס',
  TwoMonthsPostponed = 'דחוי חודשיים',
  TwoMonthsPostponed2 = "דחוי 2 ח' תשלומים",
  MonthlyChargePlusInterest = 'חודשי + ריבית',
  Credit = 'קרדיט',
  CreditOutsideTheLimit = 'קרדיט-מחוץ למסגרת',
  AccumulatingBasket = 'סל מצטבר',
  PostponedTransactionInstallments = 'פריסת העסקה הדחויה',
  ReplacementCard = 'כרטיס חליפי',
  EarlyRepayment = 'פרעון מוקדם',
  MonthlyCardFee = 'דמי כרטיס',
  CurrencyPocket = 'חיוב ארנק מטח',
  MonthlyChargeDistribution = 'חלוקת חיוב חודשי',
}

const INVALID_DETAILS_SELECTOR = '#popupWrongDetails';
const LOGIN_ERROR_SELECTOR = '#popupCardHoldersLoginError';

interface HomePageCard {
  Last4Digits: string;
  CreditLimit: number | null;
  OpenToBuy: number | null;
  CycleSummary: Array<{
    Date: string;
    CurrencySymbol: string;
  }>;
}

interface HomePageDataResult {
  Result?: {
    UserCards?: {
      Cards?: HomePageCard[];
    };
  };
}

const BOT_DETECTED_MESSAGE = 'Bot detection triggered (Radware captcha page) - aborting';
const BOT_DETECTION_MARKERS = [
  'Radware Captcha Page',
  'you are a bot',
  'Application Initialization Failed',
  'botmanager_support@radware.com',
];

async function isBotDetectionPage(page: Page): Promise<boolean> {
  try {
    const content = await page.content();
    return BOT_DETECTION_MARKERS.some(marker => content.includes(marker));
  } catch {
    // page.content() throws while a navigation is in progress
    return false;
  }
}

async function failOnBotDetection<T>(page: Page, action: () => Promise<T>): Promise<T> {
  let done = false;
  const watcher = (async (): Promise<never> => {
    while (!done) {
      if (await isBotDetectionPage(page)) {
        debug('Bot detection page detected');
        throw new Error(BOT_DETECTED_MESSAGE);
      }
      await sleep(1000);
    }
    return new Promise<never>(() => {});
  })();
  try {
    return await Promise.race([action(), watcher]);
  } finally {
    done = true;
  }
}

const categories = new Map<number, string>();

function redirectOrDialog(page: Page) {
  return Promise.race([
    waitForRedirect(page, 20000, false, [BASE_WELCOME_URL, `${BASE_WELCOME_URL}/`]),
    waitUntilElementFound(page, INVALID_DETAILS_SELECTOR, true),
    waitUntilElementFound(page, LOGIN_ERROR_SELECTOR, true),
  ]);
}

function getTransactionsUrl(monthMoment: Moment) {
  const month = monthMoment.month() + 1;
  const year = monthMoment.year();
  const date = `${year}-${month}-01`;

  /**
   * url explanation:
   * userIndex: -1 for all account owners
   * cardIndex: -1 for all cards under the account
   * all other query params are static, beside the date which changes for request per month
   */
  const url = new URL(`${BASE_API_ACTIONS_URL}/api/registered/transactionDetails/getTransactionsAndGraphs`);
  url.searchParams.set(
    'filterData',
    `{"userIndex":-1,"cardIndex":-1,"monthView":true,"date":"${date}","dates":{"startDate":"0","endDate":"0"},"bankAccount":{"bankAccountIndex":-1,"cards":null}}`,
  );
  url.searchParams.set('firstCallCardIndex', '-1');
  return url.toString();
}

interface FetchCategoryResult {
  result?: Array<{
    id: number;
    name: string;
  }>;
}

async function loadHomePageData(page: Page): Promise<Map<string, HomePageCard>> {
  debug('Loading home page data for card balances');
  const res = await fetchGetWithinPage<HomePageDataResult>(page, HOME_PAGE_DATA_URL);
  const cardMap = new Map<string, HomePageCard>();
  if (res?.Result?.UserCards?.Cards) {
    for (const card of res.Result.UserCards.Cards) {
      cardMap.set(card.Last4Digits, card);
    }
  }
  return cardMap;
}

function getCardBalance(card: HomePageCard): number | undefined {
  if (card.CreditLimit == null || card.OpenToBuy == null) return undefined;
  const balance = -(card.CreditLimit - card.OpenToBuy);
  return Math.round(balance * 100) / 100;
}

function getCardBalanceDate(card: HomePageCard): string | undefined {
  const shekelEntry = card.CycleSummary?.find(entry => entry.CurrencySymbol.includes('₪'));
  return shekelEntry ? shekelEntry.Date : undefined;
}

async function loadCategories(page: Page) {
  debug('Loading categories');
  const res = await fetchGetWithinPage<FetchCategoryResult>(page, `${BASE_API_ACTIONS_URL}/api/contents/getCategories`);
  if (res && Array.isArray(res.result)) {
    debug(`${res.result.length} categories loaded`);
    res.result?.forEach(({ id, name }) => categories.set(id, name));
  }
}

function getTransactionType(planName: string, planTypeId: number) {
  const cleanedUpTxnTypeStr = planName.replace('\t', ' ').trim() as MaxPlanName;
  switch (cleanedUpTxnTypeStr) {
    case MaxPlanName.ImmediateCharge:
    case MaxPlanName.Normal:
    case MaxPlanName.MonthlyCharge:
    case MaxPlanName.OneMonthPostponed:
    case MaxPlanName.MonthlyPostponed:
    case MaxPlanName.FuturePurchaseFinancing:
    case MaxPlanName.MonthlyPayment:
    case MaxPlanName.MonthlyPostponedInstallments:
    case MaxPlanName.ThirtyDaysPlus:
    case MaxPlanName.TwoMonthsPostponed:
    case MaxPlanName.TwoMonthsPostponed2:
    case MaxPlanName.AccumulatingBasket:
    case MaxPlanName.InternetShopping:
    case MaxPlanName.MonthlyChargePlusInterest:
    case MaxPlanName.PostponedTransactionInstallments:
    case MaxPlanName.ReplacementCard:
    case MaxPlanName.EarlyRepayment:
    case MaxPlanName.MonthlyCardFee:
    case MaxPlanName.CurrencyPocket:
    case MaxPlanName.MonthlyChargeDistribution:
      return TransactionTypes.Normal;
    case MaxPlanName.Installments:
    case MaxPlanName.Credit:
    case MaxPlanName.CreditOutsideTheLimit:
      return TransactionTypes.Installments;
    default:
      switch (planTypeId) {
        case 2:
        case 3:
          return TransactionTypes.Installments;
        case 5:
          return TransactionTypes.Normal;
        default:
          throw new Error(`Unknown transaction type ${cleanedUpTxnTypeStr as string}`);
      }
  }
}

function getInstallmentsInfo(comments: string) {
  if (!comments) {
    return undefined;
  }
  const matches = comments.match(/\d+/g);
  if (!matches || matches.length < 2) {
    return undefined;
  }

  return {
    number: parseInt(matches[0], 10),
    total: parseInt(matches[1], 10),
  };
}

function getChargedCurrency(currencyId: number | null) {
  switch (currencyId) {
    case 376:
      return SHEKEL_CURRENCY;
    case 840:
      return DOLLAR_CURRENCY;
    case 978:
      return EURO_CURRENCY;
    default:
      return undefined;
  }
}

export function getMemo({
  comments,
  fundsTransferReceiverOrTransfer,
  fundsTransferComment,
}: Pick<ScrapedTransaction, 'comments' | 'fundsTransferReceiverOrTransfer' | 'fundsTransferComment'>) {
  if (fundsTransferReceiverOrTransfer) {
    const memo = comments ? `${comments} ${fundsTransferReceiverOrTransfer}` : fundsTransferReceiverOrTransfer;
    return fundsTransferComment ? `${memo}: ${fundsTransferComment}` : memo;
  }

  return comments;
}

function mapTransaction(rawTransaction: ScrapedTransaction, options?: ScraperOptions): Transaction {
  const isPending = rawTransaction.paymentDate === null;
  const processedDate = moment(isPending ? rawTransaction.purchaseDate : rawTransaction.paymentDate).toISOString();
  const status = isPending ? TransactionStatuses.Pending : TransactionStatuses.Completed;

  const installments = getInstallmentsInfo(rawTransaction.comments);
  const identifier = installments
    ? `${rawTransaction.dealData?.arn}_${installments.number}`
    : rawTransaction.dealData?.arn;

  const result: Transaction = {
    type: getTransactionType(rawTransaction.planName, rawTransaction.planTypeId),
    date: moment(rawTransaction.purchaseDate).toISOString(),
    processedDate,
    originalAmount: -rawTransaction.originalAmount,
    originalCurrency: rawTransaction.originalCurrency,
    chargedAmount: -rawTransaction.actualPaymentAmount,
    chargedCurrency: getChargedCurrency(rawTransaction.paymentCurrency),
    description: rawTransaction.merchantName.trim(),
    memo: getMemo(rawTransaction),
    category: categories.get(rawTransaction?.categoryId),
    installments,
    identifier,
    status,
  };

  if (options?.includeRawTransaction) {
    result.rawTransaction = getRawTransaction(rawTransaction);
  }

  return result;
}
interface ScrapedTransactionsResult {
  result?: {
    transactions: ScrapedTransaction[];
  };
}

async function fetchTransactionsForMonth(page: Page, monthMoment: Moment, options?: ScraperOptions) {
  const url = getTransactionsUrl(monthMoment);

  const data = await fetchGetWithinPage<ScrapedTransactionsResult>(page, url);
  const transactionsByAccount: Record<string, Transaction[]> = {};

  if (!data || !data.result) return transactionsByAccount;

  data.result.transactions
    // Filter out non-transactions without a plan type, e.g. summary rows
    .filter(transaction => !!transaction.planName)
    .forEach((transaction: ScrapedTransaction) => {
      if (!transactionsByAccount[transaction.shortCardNumber]) {
        transactionsByAccount[transaction.shortCardNumber] = [];
      }

      const mappedTransaction = mapTransaction(transaction, options);
      transactionsByAccount[transaction.shortCardNumber].push(mappedTransaction);
    });

  return transactionsByAccount;
}

function addResult(allResults: Record<string, Transaction[]>, result: Record<string, Transaction[]>) {
  const clonedResults: Record<string, Transaction[]> = { ...allResults };
  Object.keys(result).forEach(accountNumber => {
    if (!clonedResults[accountNumber]) {
      clonedResults[accountNumber] = [];
    }
    clonedResults[accountNumber].push(...result[accountNumber]);
  });
  return clonedResults;
}

function prepareTransactions(
  txns: Transaction[],
  startMoment: moment.Moment,
  combineInstallments: boolean,
  enableTransactionsFilterByDate: boolean,
) {
  let clonedTxns = Array.from(txns);
  if (!combineInstallments) {
    clonedTxns = fixInstallments(clonedTxns);
  }
  clonedTxns = sortTransactionsByDate(clonedTxns);
  clonedTxns = enableTransactionsFilterByDate
    ? filterOldTransactions(clonedTxns, startMoment, combineInstallments || false)
    : clonedTxns;
  return clonedTxns;
}

async function fetchTransactions(page: Page, options: ScraperOptions) {
  const futureMonthsToScrape = options.futureMonthsToScrape ?? 1;
  const defaultStartMoment = moment().subtract(1, 'years');
  const startMomentLimit = moment().subtract(4, 'years');
  const startDate = options.startDate || defaultStartMoment.toDate();
  const startMoment = moment.max(startMomentLimit, moment(startDate));
  const allMonths = getAllMonthMoments(startMoment, futureMonthsToScrape);

  await loadCategories(page);
  const homePageCards = await loadHomePageData(page);

  let allResults: Record<string, Transaction[]> = {};
  for (let i = 0; i < allMonths.length; i += 1) {
    const result = await fetchTransactionsForMonth(page, allMonths[i], options);
    allResults = addResult(allResults, result);
  }

  Object.keys(allResults).forEach(accountNumber => {
    let txns = allResults[accountNumber];
    txns = prepareTransactions(
      txns,
      startMoment,
      options.combineInstallments || false,
      options.outputData?.enableTransactionsFilterByDate ?? true,
    );
    allResults[accountNumber] = txns;
  });

  return { allResults, homePageCards };
}

function getPossibleLoginResults(page: Page): PossibleLoginResults {
  const urls: PossibleLoginResults = {};
  urls[LoginResults.Success] = [SUCCESS_URL, LOGGED_IN_URL_REGEX];
  urls[LoginResults.ChangePassword] = [PASSWORD_EXPIRED_URL];
  urls[LoginResults.InvalidPassword] = [
    async () => {
      return elementPresentOnPage(page, INVALID_DETAILS_SELECTOR);
    },
  ];
  urls[LoginResults.UnknownError] = [
    async () => {
      return elementPresentOnPage(page, LOGIN_ERROR_SELECTOR);
    },
  ];
  return urls;
}

function createLoginFields(credentials: ScraperSpecificCredentials) {
  return [
    { selector: '#user-name', value: credentials.username },
    { selector: '#password', value: credentials.password },
  ];
}

type ScraperSpecificCredentials = { username: string; password: string };

class MaxScraper extends BaseScraperWithBrowser<ScraperSpecificCredentials> {
  async initialize() {
    // A caller-supplied browser takes precedence over the stealth launch
    if ('browser' in this.options || 'browserContext' in this.options) {
      await super.initialize();
      return;
    }

    this.emitProgress(ScraperProgressTypes.Initializing);

    const { timeout, args, executablePath } = this.options as any;
    const headless = this.isHeadless();
    // Sandbox flags are only needed on Linux/CI
    const requiredArgs =
      process.platform === 'linux' ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : [];
    const windowArgs = headless ? [] : ['--start-maximized'];

    debug(`launch a stealth browser with headless mode = ${headless}`);
    const browser = await puppeteerExtra.launch({
      headless,
      executablePath,
      args: [...requiredArgs, ...windowArgs, ...(args ?? [])],
      ignoreDefaultArgs: ['--enable-automation'],
      defaultViewport: null,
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

    await maskHeadlessUserAgent(this.page);

    // An HTML reply from an API endpoint is how Radware blocks background requests
    this.page.on('response', response => {
      const { origin, pathname } = new URL(response.url());
      const isHtml = response.headers()['content-type']?.includes('text/html');
      if (pathname.startsWith('/api/') && (isHtml || !response.ok())) {
        debug('suspicious API response: %d %s%s (html: %s)', response.status(), origin, pathname, !!isHtml);
      }
    });
  }

  getLoginOptions(credentials: ScraperSpecificCredentials): LoginOptions {
    return {
      loginUrl: LOGIN_URL,
      fields: createLoginFields(credentials),
      submitButtonSelector: 'app-user-login-form .general-button.send-me-code',
      preAction: () =>
        this.guardBotDetection(
          () => this.loginPreAction(),
          async () => {
            await this.navigateTo(LOGIN_URL, 'domcontentloaded');
            await this.loginPreAction();
          },
        ),
      checkReadiness: () => {
        const waitForHome = () => waitUntilElementFound(this.page, PERSONAL_AREA_SELECTOR, true);
        return this.guardBotDetection(waitForHome, waitForHome);
      },
      postAction: async () => {
        try {
          await failOnBotDetection(this.page, () => redirectOrDialog(this.page));
        } catch (e) {
          if (this.isHeadless()) throw e;
          await this.waitForManualLogin();
        }
      },
      possibleResults: getPossibleLoginResults(this.page),
      waitUntil: 'domcontentloaded',
    };
  }

  async navigateTo(url: string, waitUntil?: PuppeteerLifeCycleEvent, retries?: number): Promise<void> {
    try {
      await super.navigateTo(url, waitUntil, retries);
    } catch (e) {
      // The block page may come with an error status, which must not close a headed browser
      if (this.isHeadless() || !(await isBotDetectionPage(this.page))) throw e;
    }
  }

  private isHeadless(): boolean {
    const isCI = !process.env.DISPLAY && process.platform === 'linux';
    return isCI || !(this.options as any).showBrowser;
  }

  private async guardBotDetection(action: () => Promise<void>, afterSolve: () => Promise<void>) {
    try {
      await failOnBotDetection(this.page, action);
    } catch (e) {
      // The content check alone fails while the block page is still redirecting
      const blocked = (e as Error).message === BOT_DETECTED_MESSAGE || (await isBotDetectionPage(this.page));
      if (this.isHeadless() || !blocked) throw e;
      await this.waitForManualCaptcha();
      await afterSolve();
    }
  }

  private async waitForManualCaptcha() {
    // "Application Initialization Failed" has no CAPTCHA unless it redirects or is reloaded
    try {
      await this.page.waitForSelector('.h-captcha', { timeout: 5000 });
    } catch {
      await this.page
        .reload({ waitUntil: 'domcontentloaded' })
        .catch((e: Error) => debug('reload interrupted: %s', e.message));
    }
    debug('solve the CAPTCHA in the browser window, waiting (close the window to abort)');
    await this.resizeWindow().catch((e: Error) => debug('could not resize the window: %s', e.message));
    await this.page.waitForSelector(PERSONAL_AREA_SELECTOR, { visible: true, timeout: 0 });
    debug('CAPTCHA cleared');
  }

  // The CAPTCHA widget can stay unclickable until the window is resized or moved
  private async resizeWindow() {
    await this.page.waitForSelector('.h-captcha iframe', { timeout: 15000 }).catch(() => debug('no CAPTCHA widget'));
    await sleep(1000);
    await this.page.bringToFront();
    const session = await this.page.createCDPSession();
    const { windowId } = await session.send('Browser.getWindowForTarget');
    for (const windowState of ['normal', 'maximized'] as const) {
      await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
      await sleep(500);
    }
    await session.detach();
  }

  private async waitForManualLogin() {
    debug('automatic login stalled, finish logging in using the browser window (close it to abort)');
    await this.page.waitForFunction(
      (loggedIn: string, expired: string) =>
        new RegExp(loggedIn, 'i').test(window.location.href) || window.location.href.startsWith(expired),
      { timeout: 0, polling: 1000 },
      LOGGED_IN_URL_REGEX.source,
      PASSWORD_EXPIRED_URL,
    );
  }

  private async loginPreAction() {
    if (await elementPresentOnPage(this.page, '#closePopup')) {
      await clickButton(this.page, '#closePopup');
    }
    await clickButton(this.page, PERSONAL_AREA_SELECTOR);
    if (await elementPresentOnPage(this.page, '.login-link#private')) {
      await clickButton(this.page, '.login-link#private');
    }
    // Try twice in case it can't find it the first time
    try {
      await waitUntilElementFound(this.page, '#login-password-link', true, 10000);
    } catch {
      await sleep(1000);
      await waitUntilElementFound(this.page, '#login-password-link', true, 10000);
    }
    await clickButton(this.page, '#login-password-link');
    await waitUntilElementFound(this.page, '#login-password.tab-pane.active app-user-login-form', true);
  }

  async fetchData() {
    const { allResults, homePageCards } = await fetchTransactions(this.page, this.options);
    const accounts: TransactionsAccount[] = Object.keys(allResults).map(accountNumber => {
      const card = homePageCards.get(accountNumber);
      return {
        accountNumber,
        txns: allResults[accountNumber],
        balance: card ? getCardBalance(card) : undefined,
        balanceDate: card ? getCardBalanceDate(card) : undefined,
        cardFrame: card?.CreditLimit ?? undefined,
      };
    });

    return {
      success: true,
      accounts,
    };
  }
}

export default MaxScraper;
