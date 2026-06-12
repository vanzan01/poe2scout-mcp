/**
 * POE2Scout API Client
 * Main HTTP client with rate limiting, retries, and error handling
 */

import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios';
import { RateLimiter } from '../utils/rateLimiter.js';
import { RetryHandler } from '../utils/retryHandler.js';
import { ConfigManager, POE2ScoutConfig } from '../utils/config.js';
import {
  APIError,
  League,
  CategoriesResponse,
  UniqueItem,
  CurrencyItem,
  ItemFilters,
  LandingSplashInfo,
  UniqueBaseItem,
} from '../types/api.js';

export class POE2ScoutClient {
  private axiosInstance: AxiosInstance;
  private rateLimiter: RateLimiter;
  private retryHandler: RetryHandler;
  private configManager: ConfigManager;

  // The POE2Scout API is scoped by realm ("poe2") and league. These are
  // resolved lazily and cached so callers can keep using bare method calls.
  private realm: string;
  private leaguesCache: any[] | null = null;
  private defaultLeagueName: string | null = null;
  private uniquesByLeagueCache: Map<string, any[]> = new Map();

  constructor(config: Partial<POE2ScoutConfig> = {}) {
    this.configManager = new ConfigManager(config);
    const clientConfig = this.configManager.getConfig();

    this.realm = process.env['POE2SCOUT_REALM'] || 'poe2';

    // Initialize rate limiter
    this.rateLimiter = new RateLimiter(
      clientConfig.rateLimit?.requestsPerSecond ?? 2,
      clientConfig.rateLimit?.burstSize ?? 5
    );

    // Initialize retry handler
    this.retryHandler = new RetryHandler({
      ...(clientConfig.retries !== undefined && { retries: clientConfig.retries }),
      ...(clientConfig.retryDelay !== undefined && { retryDelay: clientConfig.retryDelay }),
    });

    // Create axios instance
    this.axiosInstance = axios.create({
      ...(clientConfig.baseURL && { baseURL: clientConfig.baseURL }),
      ...(clientConfig.timeout && { timeout: clientConfig.timeout }),
      headers: {
        'User-Agent': this.configManager.getUserAgent(),
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
    });

    this.setupInterceptors();
  }

  /**
   * Setup axios interceptors for rate limiting and error handling
   */
  private setupInterceptors(): void {
    // Request interceptor for rate limiting
    this.axiosInstance.interceptors.request.use(
      async (config) => {
        await this.rateLimiter.acquire();
        return config;
      },
      (error) => Promise.reject(error)
    );

    // Response interceptor for error enhancement
    this.axiosInstance.interceptors.response.use(
      (response) => response,
      (error) => {
        const enhancedError = this.enhanceError(error);
        return Promise.reject(enhancedError);
      }
    );
  }

  /**
   * Enhance error with additional information
   */
  private enhanceError(error: any): APIError {
    const apiError = new Error(error.message) as APIError;
    apiError.name = 'POE2ScoutAPIError';
    apiError.status = error.response?.status;
    apiError.response = error.response?.data;
    apiError.config = error.config;

    // Determine if error is retryable
    apiError.isRetryable = this.isRetryableError(error);

    return apiError;
  }

  /**
   * Check if an error is retryable
   */
  private isRetryableError(error: any): boolean {
    if (!error.response) return true; // Network errors are retryable

    const status = error.response.status;
    return status >= 500 || status === 429 || status === 408;
  }

  /**
   * Make a request with retry logic
   */
  private async request<T>(config: AxiosRequestConfig): Promise<T> {
    return this.retryHandler.execute(async () => {
      const response: AxiosResponse<T> = await this.axiosInstance.request(config);
      return response.data;
    });
  }

  /**
   * Resolve the realm-scoped league path segment.
   *
   * Accepts either a league display name ("Rise of the Abyssal") or a short
   * name ("abyssal"); both are valid in the API path. When no league is given
   * the current (non-hardcore) league is selected automatically and cached.
   */
  private async resolveLeague(league?: string): Promise<string> {
    const leagues = await this.fetchLeaguesRaw();

    if (league) {
      const match = leagues.find(
        (l) =>
          l.ShortName?.toLowerCase() === league.toLowerCase() ||
          l.Value?.toLowerCase() === league.toLowerCase()
      );
      return match?.ShortName ?? league;
    }

    if (this.defaultLeagueName) return this.defaultLeagueName;

    const current =
      leagues.find((l) => l.IsCurrent && !String(l.ShortName).endsWith('hc')) ??
      leagues.find((l) => l.IsCurrent) ??
      leagues[0];
    const resolved: string = current?.ShortName ?? 'standard';
    this.defaultLeagueName = resolved;
    return resolved;
  }

  /**
   * Fetch and cache the raw leagues list.
   */
  private async fetchLeaguesRaw(): Promise<any[]> {
    if (this.leaguesCache) return this.leaguesCache;
    const leagues = await this.request<any[]>({
      method: 'GET',
      url: `/${this.realm}/Leagues`,
    });
    this.leaguesCache = Array.isArray(leagues) ? leagues : [];
    return this.leaguesCache;
  }

  /**
   * Get all available leagues
   */
  async getLeagues(): Promise<League[]> {
    return (await this.fetchLeaguesRaw()) as unknown as League[];
  }

  /**
   * Get all item categories (unique and currency) for a league
   */
  async getItemCategories(league?: string): Promise<CategoriesResponse> {
    const leagueName = await this.resolveLeague(league);
    return this.request<CategoriesResponse>({
      method: 'GET',
      url: `/${this.realm}/Leagues/${encodeURIComponent(leagueName)}/Items/Categories`,
    });
  }

  /**
   * Get unique items by category
   */
  async getUniqueItems(
    category: string,
    options: {
      league?: string;
      search?: string;
      page?: number;
      limit?: number;
    } = {}
  ): Promise<{ items: UniqueItem[]; total?: number; pages?: number; currentPage?: number }> {
    const leagueName = await this.resolveLeague(options.league);

    const params = new URLSearchParams();
    params.append('Category', category);
    if (options.search) params.append('Search', options.search);
    if (options.page) params.append('Page', options.page.toString());
    if (options.limit) params.append('PerPage', options.limit.toString());

    const data = await this.request<any>({
      method: 'GET',
      url: `/${this.realm}/Leagues/${encodeURIComponent(leagueName)}/Uniques/ByCategory?${params.toString()}`,
    });

    return {
      items: (data?.Items ?? []) as UniqueItem[],
      total: data?.Total,
      pages: data?.Pages,
      currentPage: data?.CurrentPage,
    };
  }

  /**
   * Get currency items by category.
   *
   * The API's Search parameter is unreliable for currencies, so when a search
   * term is supplied it is applied client-side against the category contents.
   */
  async getCurrencyItems(
    category: string,
    options: {
      league?: string;
      search?: string;
      page?: number;
      limit?: number;
    } = {}
  ): Promise<{ items: CurrencyItem[]; total?: number; pages?: number; currentPage?: number }> {
    const leagueName = await this.resolveLeague(options.league);

    const params = new URLSearchParams();
    params.append('Category', category);
    // Fetch a generous page so client-side filtering has the full category.
    params.append('PerPage', (options.search ? 200 : options.limit ?? 100).toString());
    if (options.page) params.append('Page', options.page.toString());

    const data = await this.request<any>({
      method: 'GET',
      url: `/${this.realm}/Leagues/${encodeURIComponent(leagueName)}/Currencies/ByCategory?${params.toString()}`,
    });

    let items: any[] = data?.Items ?? [];

    if (options.search) {
      const q = options.search.toLowerCase();
      items = items.filter(
        (it) =>
          it?.Text?.toLowerCase().includes(q) ||
          it?.ApiId?.toLowerCase().includes(q) ||
          it?.ItemMetadata?.name?.toLowerCase().includes(q)
      );
    }

    if (options.limit) items = items.slice(0, options.limit);

    return {
      items: items as CurrencyItem[],
      total: data?.Total,
      pages: data?.Pages,
      currentPage: data?.CurrentPage,
    };
  }

  /**
   * Get all items (unique and currency) - DEPRECATED: Use searchItems instead
   * This method is disabled as the /items endpoint doesn't exist on POE2Scout API
   */
  async getAllItems(
    options: {
      league?: string;
      search?: string;
      page?: number;
      limit?: number;
    } = {}
  ): Promise<{
    uniqueItems: UniqueItem[];
    currencyItems: CurrencyItem[];
  }> {
    // Use searchItems as a fallback since /items endpoint doesn't exist
    if (options.search) {
      return this.searchItems(options.search, {
        ...(options.league && { league: options.league }),
        ...(options.limit && { limit: options.limit }),
      });
    }
    
    // Return empty results if no search query
    return {
      uniqueItems: [],
      currencyItems: [],
    };
  }

  /**
   * Get item price history.
   *
   * The API requires LogCount to be a multiple of 4; `days` (if supplied) is
   * interpreted as roughly two data points per day, otherwise 24 logs.
   */
  async getItemHistory(
    itemId: string,
    options: {
      league?: string;
      days?: number;
    } = {}
  ): Promise<{
    priceHistory: Array<{
      timestamp: string;
      value: number;
      count: number;
    }>;
  }> {
    const leagueName = await this.resolveLeague(options.league);

    let logCount = options.days ? options.days * 2 : 24;
    logCount = Math.max(4, Math.round(logCount / 4) * 4);

    const data = await this.request<any>({
      method: 'GET',
      url: `/${this.realm}/Leagues/${encodeURIComponent(leagueName)}/Items/${encodeURIComponent(itemId)}/History?LogCount=${logCount}`,
    });

    const logs = (data?.PriceHistory ?? []) as Array<any>;
    return {
      priceHistory: logs.map((l) => ({
        timestamp: l.Time,
        value: l.Price,
        count: l.Quantity,
      })),
    };
  }

  /**
   * Get item filters (available items for filtering)
   */
  async getItemFilters(): Promise<ItemFilters> {
    return this.request<ItemFilters>({
      method: 'GET',
      url: `/Realms/${this.realm}/Filters`,
    });
  }

  /**
   * Get landing page splash information
   */
  async getLandingSplashInfo(): Promise<LandingSplashInfo> {
    return this.request<LandingSplashInfo>({
      method: 'GET',
      url: `/Realms/${this.realm}/LandingSplashInfo`,
    });
  }

  /**
   * Fetch every unique item for a league across all unique categories.
   *
   * The new API has no dedicated base-item endpoint, so base-name lookups are
   * derived from the full unique listing (cached per league).
   */
  private async fetchAllUniques(league?: string): Promise<any[]> {
    const leagueName = await this.resolveLeague(league);
    const cached = this.uniquesByLeagueCache.get(leagueName);
    if (cached) return cached;

    const categories = await this.getItemCategories(leagueName);
    const uniqueCategories = ((categories as any)?.UniqueCategories ?? []) as Array<any>;

    const all: any[] = [];
    for (const cat of uniqueCategories) {
      const apiId = cat.ApiId;
      if (!apiId) continue;
      // Page through the category (capped for safety).
      for (let page = 1; page <= 10; page++) {
        const data = await this.request<any>({
          method: 'GET',
          url: `/${this.realm}/Leagues/${encodeURIComponent(leagueName)}/Uniques/ByCategory?Category=${encodeURIComponent(apiId)}&Page=${page}&PerPage=100`,
        });
        const items = (data?.Items ?? []) as Array<any>;
        all.push(...items);
        if (!data?.Pages || page >= data.Pages) break;
      }
    }

    this.uniquesByLeagueCache.set(leagueName, all);
    return all;
  }

  /**
   * Get unique base items (distinct base types across all uniques)
   */
  async getUniqueBaseItems(): Promise<UniqueBaseItem[]> {
    const all = await this.fetchAllUniques();
    const byBase = new Map<string, UniqueBaseItem>();

    for (const it of all) {
      const baseType: string = it?.Type ?? it?.ItemMetadata?.base_type ?? '';
      if (!baseType) continue;
      const category: string = it?.CategoryApiId ?? '';
      const existing = byBase.get(baseType);
      if (existing) {
        existing.variants.push({ name: it?.Name ?? it?.Text ?? '', category });
      } else {
        byBase.set(baseType, {
          name: baseType,
          category,
          variants: [{ name: it?.Name ?? it?.Text ?? '', category }],
        });
      }
    }

    return Array.from(byBase.values());
  }

  /**
   * Get uniques by base name (matched against the item's base type)
   */
  async getUniquesByBaseName(baseName: string): Promise<UniqueItem[]> {
    const all = await this.fetchAllUniques();
    const q = baseName.toLowerCase();
    return all.filter((it) => {
      const baseType: string = it?.Type ?? it?.ItemMetadata?.base_type ?? '';
      return baseType.toLowerCase().includes(q);
    }) as UniqueItem[];
  }

  /**
   * Get currency item by API ID
   */
  async getCurrencyById(apiId: string, league?: string): Promise<CurrencyItem> {
    const leagueName = await this.resolveLeague(league);
    return this.request<CurrencyItem>({
      method: 'GET',
      url: `/${this.realm}/Leagues/${encodeURIComponent(leagueName)}/Currencies/${encodeURIComponent(apiId)}`,
    });
  }

  /**
   * Search for items across all categories
   */
  async searchItems(
    query: string,
    options: {
      league?: string;
      category?: string;
      type?: 'unique' | 'currency' | 'all';
      limit?: number;
    } = {}
  ): Promise<{
    uniqueItems: UniqueItem[];
    currencyItems: CurrencyItem[];
    total: number;
  }> {
    let uniqueItems: UniqueItem[] = [];
    let currencyItems: CurrencyItem[] = [];

    // Search currency items if type is 'currency' or 'all'
    if (!options.type || options.type === 'all' || options.type === 'currency') {
      try {
        // Search only the main currency category
        const items = await this.getCurrencyItems('currency', {
          ...(options.league && { league: options.league }),
          limit: 50, // Get more items to filter client-side
        });
        
        if (items && items.items && Array.isArray(items.items)) {
          // Client-side filtering by name
          const filtered = items.items.filter((item: any) => 
            (item.text && item.text.toLowerCase().includes(query.toLowerCase())) ||
            (item.itemMetadata?.name && item.itemMetadata.name.toLowerCase().includes(query.toLowerCase()))
          );
          currencyItems.push(...filtered);
        }
      } catch (error) {
        console.warn('Currency search failed:', error);
      }
    }

    // Search unique items if type is 'unique' or 'all' (only if user specifically requests)
    if (options.type === 'unique' || (options.type === 'all' && currencyItems.length === 0)) {
      try {
        // Search only accessories category to avoid issues
        const items = await this.getUniqueItems('accessory', {
          ...(options.league && { league: options.league }),
          limit: 30, // Smaller limit to avoid issues
        });
        
        if (items && items.items && Array.isArray(items.items)) {
          // Client-side filtering by name
          const filtered = items.items.filter((item: any) => 
            item.name && item.name.toLowerCase().includes(query.toLowerCase())
          );
          uniqueItems.push(...filtered);
        }
      } catch (error) {
        console.warn('Unique items search failed:', error);
      }
    }

    // Apply global limit if specified
    if (options.limit) {
      const totalItems = uniqueItems.length + currencyItems.length;
      if (totalItems > options.limit) {
        const ratio = uniqueItems.length / totalItems;
        const uniqueLimit = Math.floor(options.limit * ratio);
        const currencyLimit = options.limit - uniqueLimit;
        
        uniqueItems = uniqueItems.slice(0, uniqueLimit);
        currencyItems = currencyItems.slice(0, currencyLimit);
      }
    }

    return {
      uniqueItems,
      currencyItems,
      total: uniqueItems.length + currencyItems.length,
    };
  }

  /**
   * Get client status and health information
   */
  getStatus(): {
    rateLimiter: ReturnType<RateLimiter['getStatus']>;
    retryConfig: ReturnType<RetryHandler['getConfig']>;
    config: POE2ScoutConfig;
  } {
    return {
      rateLimiter: this.rateLimiter.getStatus(),
      retryConfig: this.retryHandler.getConfig(),
      config: this.configManager.getConfig(),
    };
  }

  /**
   * Update client configuration
   */
  updateConfig(updates: Partial<POE2ScoutConfig>): void {
    this.configManager.updateConfig(updates);
    const config = this.configManager.getConfig();

    // Update rate limiter if rate limit config changed
    if (updates.rateLimit) {
      this.rateLimiter.updateConfig(
        config.rateLimit?.requestsPerSecond ?? 2,
        config.rateLimit?.burstSize ?? 5
      );
    }

    // Update retry handler if retry config changed
    if (updates.retries || updates.retryDelay) {
      this.retryHandler.updateConfig({
        ...(config.retries !== undefined && { retries: config.retries }),
        ...(config.retryDelay !== undefined && { retryDelay: config.retryDelay }),
      });
    }

    // Update axios instance settings
    if (config.timeout !== undefined) {
      this.axiosInstance.defaults.timeout = config.timeout;
    }
    this.axiosInstance.defaults.headers['User-Agent'] = this.configManager.getUserAgent();
  }

  /**
   * Clear rate limiter queue (useful for testing)
   */
  clearQueue(): void {
    this.rateLimiter.clear();
  }
}
