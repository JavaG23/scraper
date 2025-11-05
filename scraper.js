// Optimized Loudoun County Property Records Scraper
// Install dependencies: npm install puppeteer csv-writer

const puppeteer = require('puppeteer');
const createCsvWriter = require('csv-writer').createObjectCsvWriter;
const fs = require('fs').promises;
const path = require('path');

// Configuration
const CONFIG = {
  baseUrl: 'https://reparcelasmt.loudoun.gov/',
  searchUrl: 'https://reparcelasmt.loudoun.gov/pt/search/commonsearch.aspx?mode=parid',
  delay: 3000,
  pageLoadDelay: 4000,
  outputCsv: 'loudoun_properties.csv',
  detailedCsv: 'loudoun_properties_detailed.csv',
  maxResults: 1000, // Server limit
  consecutiveFailuresThreshold: 10, // Stop after this many consecutive failures
  startPattern: '0', // Starting parcel ID prefix
  endPattern: '7' // Ending parcel ID prefix (701307830000)
};

// Fields to exclude from output
const EXCLUDED_FIELDS = [
  'owner_instrument_number',
  'parcel_billing_district',
  'parcel_election_district',
  'parcel_garageprkgsp_community',
  'parcel_living_units',
  'parcel_solar_exemption',
  'parcel_special_ad_valorem_tax_district'
];

class LoudounScraper {
  constructor() {
    this.browser = null;
    this.page = null;
    this.allProperties = [];
    this.searchedPatterns = [];
    this.failedPatterns = [];
    this.consecutiveFailures = 0;
    this.lastSuccessfulPattern = null;
  }

  async initialize() {
    console.log('Launching browser...');
    this.browser = await puppeteer.launch({
      headless: false,
      defaultViewport: { width: 1280, height: 800 }
    });
    this.page = await this.browser.newPage();
    await this.page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
    
    // Add listener for page crashes
    this.page.on('error', error => {
      console.error('Page crashed:', error);
      this.consecutiveFailures++;
    });
  }

  async delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async getUniqueFilename(baseFilename) {
    const dir = process.cwd();
    const ext = path.extname(baseFilename);
    const nameWithoutExt = path.basename(baseFilename, ext);
    
    let filename = baseFilename;
    let counter = 1;
    
    try {
      while (true) {
        const fullPath = path.join(dir, filename);
        try {
          await fs.access(fullPath);
          filename = `${nameWithoutExt}_${counter}${ext}`;
          counter++;
        } catch {
          return filename;
        }
      }
    } catch (error) {
      console.error('Error checking file existence:', error);
      return baseFilename;
    }
  }

  // Check if page shows an error or has crashed
  async checkPageHealth() {
    try {
      // Check if page is responsive
      const title = await this.page.title();
      
      // Check for "no results" message (this is OK, not an error)
      const noResultsFound = await this.page.evaluate(() => {
        const content = document.body.innerText;
        return content.includes('Your search did not find any records');
      });
      
      if (noResultsFound) {
        return { healthy: true, noResults: true };
      }
      
      // Check for error messages
      const hasError = await this.page.evaluate(() => {
        const content = document.body.innerText;
        return content.includes('error') || 
               content.includes('Error') ||
               content.includes('unavailable') ||
               content.includes('not responding') ||
               document.querySelector('body').children.length === 0;
      });
      
      if (hasError) {
        return { healthy: false, error: 'Error message detected on page' };
      }
      
      return { healthy: true, noResults: false };
    } catch (error) {
      return { healthy: false, error: error.message };
    }
  }

  // Get result count from search results page
  async getResultCount() {
    try {
      const resultInfo = await this.page.evaluate(() => {
        // Check for "too many results" error message
        const errorMsg = document.querySelector('td[align="center"][valign="top"]');
        if (errorMsg) {
          const text = errorMsg.innerText;
          const match = text.match(/Total found:\s*(\d+)\s*records/);
          if (match) {
            return { count: parseInt(match[1]), truncated: true };
          }
        }
        
        // Check for normal result count display
        const resultTable = document.querySelector('tr[style*="font-face"]');
        if (resultTable) {
          const text = resultTable.innerText;
          const match = text.match(/of\s*(\d+)/);
          if (match) {
            const count = parseInt(match[1]);
            return { count: count, truncated: count >= 1000 };
          }
        }
        
        return { count: 0, truncated: false };
      });
      
      return resultInfo;
    } catch (error) {
      console.error('Error getting result count:', error.message);
      return { count: 0, truncated: false };
    }
  }

  // Recursive function to generate optimal search patterns
  async searchWithPattern(pattern) {
    console.log(`\nSearching pattern: ${pattern}*`);
    
    // Check for consecutive failures
    if (this.consecutiveFailures >= CONFIG.consecutiveFailuresThreshold) {
      console.log(`\n!!! STOPPING: ${CONFIG.consecutiveFailuresThreshold} consecutive failures detected !!!`);
      return { shouldStop: true };
    }
    
    try {
      await this.page.goto(CONFIG.searchUrl, { 
        waitUntil: 'networkidle0',
        timeout: 30000 
      });
      await this.delay(1000);

      // Check page health
      const health = await this.checkPageHealth();
      if (!health.healthy) {
        console.log(`  Page health check failed: ${health.error}`);
        this.consecutiveFailures++;
        this.failedPatterns.push(pattern);
        return { properties: [], needsSubdivision: false };
      }

      // Enter search pattern
      await this.page.waitForSelector('#inpParid', { timeout: 10000 });
      await this.page.click('#inpParid', { clickCount: 3 });
      await this.page.type('#inpParid', `${pattern}*`, { delay: 100 });
      
      // Click search
      await this.page.click('#btSearch');
      await this.delay(CONFIG.pageLoadDelay);

      // Check page health after search
      const healthAfter = await this.checkPageHealth();
      if (!healthAfter.healthy) {
        console.log(`  Page unhealthy after search: ${healthAfter.error}`);
        this.consecutiveFailures++;
        this.failedPatterns.push(pattern);
        return { properties: [], needsSubdivision: false };
      }

      if (healthAfter.noResults) {
        console.log(`  No results for ${pattern}*`);
        this.consecutiveFailures++;
        this.searchedPatterns.push(pattern);
        return { properties: [], needsSubdivision: false };
      }

      // Check if single result (direct to details page)
      const currentUrl = this.page.url();
      if (currentUrl.includes('Datalet.aspx')) {
        console.log('  Single result - extracting details');
        const propertyData = await this.extractAllDetailsFromPage();
        if (propertyData && propertyData.parcelId) {
          this.consecutiveFailures = 0;
          this.lastSuccessfulPattern = pattern;
          this.searchedPatterns.push(pattern);
          return { properties: [propertyData], needsSubdivision: false };
        }
        this.consecutiveFailures++;
        return { properties: [], needsSubdivision: false };
      }

      // Get result count
      const { count, truncated } = await this.getResultCount();
      console.log(`  Found ${count} results${truncated ? ' (TRUNCATED - needs subdivision)' : ''}`);

      if (truncated && count > CONFIG.maxResults) {
        // Need to subdivide this pattern
        console.log(`  Pattern ${pattern}* has too many results, subdividing...`);
        this.consecutiveFailures = 0;
        this.lastSuccessfulPattern = pattern;
        return { properties: [], needsSubdivision: true };
      }

      // Extract properties from all pages
      const properties = await this.extractAllPages();
      
      if (properties.length > 0) {
        this.consecutiveFailures = 0;
        this.lastSuccessfulPattern = pattern;
      } else {
        this.consecutiveFailures++;
      }
      
      this.searchedPatterns.push(pattern);
      return { properties, needsSubdivision: false };

    } catch (error) {
      console.error(`  Error searching ${pattern}:`, error.message);
      this.consecutiveFailures++;
      this.failedPatterns.push(pattern);
      return { properties: [], needsSubdivision: false };
    }
  }

  // Extract properties from all result pages
  async extractAllPages() {
    const allProperties = [];
    let pageNum = 1;
    let hasNextPage = true;

    while (hasNextPage) {
      console.log(`    Processing page ${pageNum}`);
      
      const pageProperties = await this.page.evaluate(() => {
        const rows = document.querySelectorAll('tr.SearchResults');
        const data = [];
        
        rows.forEach(row => {
          const cells = row.querySelectorAll('td');
          if (cells.length >= 7) {
            data.push({
              parcelId: cells[1]?.innerText.trim() || '',
              owner: cells[2]?.innerText.trim() || '',
              propertyAddress: cells[3]?.innerText.trim() || '',
              unitNumber: cells[4]?.innerText.trim() || '',
              taxMap: cells[5]?.innerText.trim() || '',
              lastSale: cells[6]?.innerText.trim() || ''
            });
          }
        });
        
        return data;
      });

      allProperties.push(...pageProperties);
      console.log(`      Found ${pageProperties.length} properties`);

      // Check for next page
      const hasNext = await this.page.evaluate(() => {
        const links = Array.from(document.querySelectorAll('a'));
        return links.some(link => {
          const text = link.innerText || link.textContent;
          return text && text.includes('Next') && text.includes('>>');
        });
      });

      if (hasNext) {
        try {
          await this.page.evaluate(() => {
            const links = Array.from(document.querySelectorAll('a'));
            const nextLink = links.find(link => {
              const text = link.innerText || link.textContent;
              return text && text.includes('Next') && text.includes('>>');
            });
            if (nextLink) nextLink.click();
          });
          
          await this.delay(CONFIG.pageLoadDelay);
          
          const stillHasResults = await this.page.$('.SearchResults');
          if (!stillHasResults) {
            hasNextPage = false;
          } else {
            pageNum++;
          }
        } catch (error) {
          console.log(`      Navigation error, stopping pagination`);
          hasNextPage = false;
        }
      } else {
        hasNextPage = false;
      }
    }

    return allProperties;
  }

  // Recursively search with subdivision
  async recursiveSearch(pattern, depth = 0) {
    if (depth > 10) {
      console.log(`  Max depth reached for pattern ${pattern}, skipping`);
      return [];
    }

    const result = await this.searchWithPattern(pattern);
    
    if (result.shouldStop) {
      return { properties: [], shouldStop: true };
    }

    if (!result.needsSubdivision) {
      return { properties: result.properties, shouldStop: false };
    }

    // Subdivide pattern
    console.log(`  Subdividing pattern ${pattern}* into 10 sub-patterns`);
    const allProperties = [];
    
    for (let i = 0; i <= 9; i++) {
      const subPattern = `${pattern}${i}`;
      const subResult = await this.recursiveSearch(subPattern, depth + 1);
      
      if (subResult.shouldStop) {
        return { properties: allProperties, shouldStop: true };
      }
      
      allProperties.push(...subResult.properties);
      await this.delay(CONFIG.delay);
    }

    return { properties: allProperties, shouldStop: false };
  }

  async runPhase1() {
    console.log('\n=== PHASE 1: Collecting all properties ===\n');
    console.log('Using optimized hierarchical search pattern');
    console.log(`Search range: ${CONFIG.startPattern}* to ${CONFIG.endPattern}*\n`);
    
    // Start with top-level patterns
    for (let i = parseInt(CONFIG.startPattern); i <= parseInt(CONFIG.endPattern); i++) {
      const pattern = i.toString();
      console.log(`\n--- Starting search for pattern ${pattern}* ---`);
      
      const result = await this.recursiveSearch(pattern);
      
      if (result.shouldStop) {
        console.log('\n!!! SEARCH STOPPED DUE TO ERRORS !!!');
        await this.generateStopReport();
        break;
      }
      
      this.allProperties.push(...result.properties);
      console.log(`  Total properties collected so far: ${this.allProperties.length}`);
      
      await this.delay(CONFIG.delay);
    }

    console.log(`\n=== Phase 1 Complete ===`);
    console.log(`Total properties collected: ${this.allProperties.length}`);
    
    if (this.allProperties.length === 0) {
      console.log('WARNING: No properties were collected.');
      return;
    }
    
    // Remove duplicates
    const uniqueProperties = this.allProperties.filter((property, index, self) =>
      index === self.findIndex(p => p.parcelId === property.parcelId)
    );
    
    this.allProperties = uniqueProperties;
    console.log(`Unique properties: ${this.allProperties.length}`);
    
    const uniqueFilename = await this.getUniqueFilename(CONFIG.outputCsv);
    await this.saveToCSV(this.allProperties, uniqueFilename);
  }

  async generateStopReport() {
    const report = `
=== SCRAPER STOPPED REPORT ===
Timestamp: ${new Date().toISOString()}

REASON: ${this.consecutiveFailures >= CONFIG.consecutiveFailuresThreshold ? 
  `${CONFIG.consecutiveFailuresThreshold} consecutive failures detected` : 
  'Manual stop or error'}

PROGRESS:
- Properties collected: ${this.allProperties.length}
- Patterns successfully searched: ${this.searchedPatterns.length}
- Last successful pattern: ${this.lastSuccessfulPattern || 'None'}
- Failed patterns: ${this.failedPatterns.length}

SUCCESSFULLY SEARCHED PATTERNS:
${this.searchedPatterns.join(', ') || 'None'}

FAILED PATTERNS (need retry):
${this.failedPatterns.join(', ') || 'None'}

RECOMMENDATION:
${this.failedPatterns.length > 0 ? 
  'The site may have gone down. Wait and retry the failed patterns listed above.' :
  'All attempted patterns were processed before stopping.'}
`;

    console.log(report);
    const reportFilename = await this.getUniqueFilename('scraper_stop_report.txt');
    await fs.writeFile(reportFilename, report);
    console.log(`Stop report saved to ${reportFilename}`);
    
    // Save whatever data we have
    if (this.allProperties.length > 0) {
      const emergencyFilename = await this.getUniqueFilename('emergency_backup.csv');
      await this.saveToCSV(this.allProperties, emergencyFilename);
      console.log(`Emergency backup saved to ${emergencyFilename}`);
    }
  }

  // [Rest of the methods remain the same: extractAllDetailsFromPage, 
  // classifyPropertyType, getParcelDetails, runPhase2, normalizeAddressForComparison,
  // saveToCSV, generateReport, close]

  async extractAllDetailsFromPage() {
    try {
      const allData = await this.page.evaluate(() => {
        const data = {};
        const headerCells = document.querySelectorAll('.DataletHeaderTop');
        for (const cell of headerCells) {
          const text = cell.innerText || cell.textContent;
          if (text && text.includes('PARID:')) {
            data.parcelId = text.replace('PARID:', '').trim();
            break;
          }
        }
        const ownerTable = document.querySelector('#Owner');
        if (ownerTable) {
          const rows = ownerTable.querySelectorAll('tr');
          rows.forEach((row, index) => {
            const heading = row.querySelector('.DataletSideHeading');
            const dataCell = row.querySelector('.DataletData');
            if (heading && dataCell) {
              const fieldName = heading.innerText.trim();
              const fieldValue = dataCell.innerText.trim();
              if (fieldName === 'Mailing Address') {
                data.owner_mailing_address_line1 = (fieldValue && fieldValue !== '&nbsp;') ? fieldValue : '';
                if (index + 1 < rows.length) {
                  const nextData1 = rows[index + 1].querySelector('.DataletData');
                  data.owner_mailing_address_line2 = nextData1 ? (nextData1.innerText.trim() !== '&nbsp;' ? nextData1.innerText.trim() : '') : '';
                } else {
                  data.owner_mailing_address_line2 = '';
                }
                if (index + 2 < rows.length) {
                  const nextData2 = rows[index + 2].querySelector('.DataletData');
                  data.owner_mailing_address_line3 = nextData2 ? (nextData2.innerText.trim() !== '&nbsp;' ? nextData2.innerText.trim() : '') : '';
                } else {
                  data.owner_mailing_address_line3 = '';
                }
              } else if (fieldName !== '.' && fieldName !== '&nbsp;') {
                const cleanFieldName = fieldName.replace(/[^a-zA-Z0-9\s]/g, '').replace(/\s+/g, '_').toLowerCase();
                if (cleanFieldName && fieldValue && fieldValue !== '&nbsp;') {
                  data[`owner_${cleanFieldName}`] = fieldValue;
                }
              }
            }
          });
        }
        const parcelTable = document.querySelector('#Parcel');
        if (parcelTable) {
          const rows = parcelTable.querySelectorAll('tr');
          rows.forEach(row => {
            const heading = row.querySelector('.DataletSideHeading');
            const dataCell = row.querySelector('.DataletData');
            if (heading && dataCell) {
              const fieldName = heading.innerText.trim();
              const fieldValue = dataCell.innerText.trim();
              const cleanFieldName = fieldName.replace(/[^a-zA-Z0-9\s]/g, '').replace(/\s+/g, '_').toLowerCase();
              if (cleanFieldName && fieldValue && fieldValue !== '&nbsp;') {
                data[`parcel_${cleanFieldName}`] = fieldValue;
              }
            }
          });
        }
        return data;
      });
      return allData;
    } catch (error) {
      console.error('Error extracting details:', error.message);
      return null;
    }
  }

  classifyPropertyType(stateUseClass, structureOccupancy) {
    const useClass = (stateUseClass || '').toLowerCase();
    const occupancy = (structureOccupancy || '').toLowerCase();
    let propertyType = 'UNKNOWN';
    let propertySubcategory = 'UNKNOWN';
    if (useClass.includes('single family') || useClass.includes('residential')) {
      propertyType = 'RESIDENTIAL';
      if (occupancy.includes('townhouse')) {
        propertySubcategory = 'TOWNHOUSE';
      } else if (occupancy.includes('single') || occupancy.includes('detached')) {
        propertySubcategory = 'SINGLE_FAMILY';
      } else if (occupancy.includes('condo')) {
        propertySubcategory = 'CONDO';
      } else {
        propertySubcategory = 'SINGLE_FAMILY';
      }
    } else if (useClass.includes('multi') || useClass.includes('apartment')) {
      propertyType = 'RESIDENTIAL';
      propertySubcategory = 'MULTI_FAMILY';
    } else if (useClass.includes('condo')) {
      propertyType = 'RESIDENTIAL';
      propertySubcategory = 'CONDO';
    } else if (useClass.includes('commercial') || useClass.includes('office') || 
             useClass.includes('retail') || useClass.includes('store')) {
      propertyType = 'COMMERCIAL';
      if (occupancy.includes('office') || useClass.includes('office')) {
        propertySubcategory = 'OFFICE';
      } else if (occupancy.includes('retail') || useClass.includes('retail')) {
        propertySubcategory = 'RETAIL';
      } else if (occupancy.includes('warehouse')) {
        propertySubcategory = 'WAREHOUSE';
      } else {
        propertySubcategory = 'COMMERCIAL_OTHER';
      }
    } else if (useClass.includes('industrial') || useClass.includes('manufacturing')) {
      propertyType = 'INDUSTRIAL';
      propertySubcategory = 'INDUSTRIAL';
    } else if (useClass.includes('agricultural') || useClass.includes('farm')) {
      propertyType = 'AGRICULTURAL';
      propertySubcategory = 'AGRICULTURAL';
    } else if (useClass.includes('vacant') || useClass.includes('land')) {
      propertyType = 'VACANT_LAND';
      propertySubcategory = 'VACANT';
    }
    return { propertyType, propertySubcategory };
  }

  async getParcelDetails(parcelId) {
    try {
      console.log(`Fetching details for: ${parcelId}`);
      await this.page.goto(CONFIG.searchUrl, { waitUntil: 'networkidle0' });
      await this.delay(1000);
      await this.page.waitForSelector('#inpParid');
      await this.page.click('#inpParid', { clickCount: 3 });
      await this.page.type('#inpParid', parcelId, { delay: 50 });
      await this.page.click('#btSearch');
      await this.delay(CONFIG.pageLoadDelay);
      const currentUrl = this.page.url();
      if (!currentUrl.includes('Datalet.aspx')) {
        const resultLink = await this.page.$('tr.SearchResults a');
        if (resultLink) {
          await resultLink.click();
          await this.delay(CONFIG.pageLoadDelay);
        } else {
          return {};
        }
      }
      const details = await this.extractAllDetailsFromPage();
      if (!details || Object.keys(details).length === 0) {
        console.log(`  Warning: No details for ${parcelId}`);
        return {};
      }
      console.log(`  Extracted ${Object.keys(details).length} fields`);
      return details;
    } catch (error) {
      console.error(`Error getting details for ${parcelId}:`, error.message);
      return {};
    }
  }

  async runPhase2() {
    console.log('\n=== PHASE 2: Getting detailed information ===\n');
    if (this.allProperties.length === 0) {
      console.log('ERROR: No properties from Phase 1.');
      return [];
    }
    const detailedProperties = [];
    let savedFilename = '';
    const batchSize = 50;
    for (let i = 0; i < this.allProperties.length; i += batchSize) {
      const batch = this.allProperties.slice(i, i + batchSize);
      console.log(`\nBatch ${Math.floor(i/batchSize) + 1} of ${Math.ceil(this.allProperties.length/batchSize)}`);
      for (const property of batch) {
        const hasDetailedData = property.owner_name || property.owner_mailing_address_line1;
        let details;
        if (hasDetailedData) {
          console.log(`  Using existing details for ${property.parcelId}`);
          details = { ...property };
        } else {
          details = await this.getParcelDetails(property.parcelId);
          if (!details || Object.keys(details).length === 0) {
            console.log(`  Warning: Could not extract details for ${property.parcelId}`);
            details = {};
          }
        }
        const mergedData = {
          parcelId: property.parcelId,
          ...details,
          owner: property.owner || details.owner_name || '',
          propertyAddress: property.propertyAddress || details.parcel_primary_address || '',
          unitNumber: property.unitNumber || '',
          taxMap: property.taxMap || details.parcel_tax_map || '',
          lastSale: property.lastSale || ''
        };
        const { propertyType, propertySubcategory } = this.classifyPropertyType(
          mergedData.parcel_state_use_class,
          mergedData.parcel_structure_occupancy
        );
        mergedData.property_type = propertyType;
        mergedData.property_subcategory = propertySubcategory;
        EXCLUDED_FIELDS.forEach(field => delete mergedData[field]);
        const mailingAddr = this.normalizeAddressForComparison(mergedData.owner_mailing_address_line1 || '');
        const primaryAddr = this.normalizeAddressForComparison(mergedData.parcel_primary_address || mergedData.propertyAddress || '');
        let addressMatch;
        if (propertyType === 'RESIDENTIAL') {
          addressMatch = (mailingAddr && primaryAddr && mailingAddr === primaryAddr) ? 'OWNER_OCCUPIED' : 'LIKELY_RENTED';
        } else {
          addressMatch = 'N/A';
        }
        mergedData.address_match = addressMatch;
        detailedProperties.push(mergedData);
        if (!hasDetailedData) {
          await this.delay(CONFIG.delay);
        }
      }
      const uniqueFilename = await this.getUniqueFilename(CONFIG.detailedCsv);
      savedFilename = uniqueFilename;
      await this.saveToCSV(detailedProperties, uniqueFilename);
      console.log(`Progress saved. ${detailedProperties.length} properties processed.`);
    }
    return { properties: detailedProperties, filename: savedFilename };
  }

  normalizeAddressForComparison(address) {
    if (!address) return '';
    return address.toLowerCase().replace(/[.,#]/g, '').replace(/\s+/g, ' ').trim();
  }

  async saveToCSV(data, filename) {
    if (data.length === 0) {
      console.log('No data to save');
      return;
    }
    const allColumns = new Set();
    data.forEach(record => Object.keys(record).forEach(key => allColumns.add(key)));
    const columnOrder = ['parcelId', 'property_type', 'property_subcategory', 'owner_name',
      'owner_mailing_address_line1', 'owner_mailing_address_line2', 'owner_mailing_address_line3',
      'parcel_primary_address', 'address_match', 'lastSale', 'owner', 'propertyAddress',
      'unitNumber', 'taxMap'];
    const sortedColumns = [];
    columnOrder.forEach(col => {
      if (allColumns.has(col)) {
        sortedColumns.push(col);
        allColumns.delete(col);
      }
    });
    const remainingCols = Array.from(allColumns).sort();
    sortedColumns.push(...remainingCols);
    const headers = sortedColumns.map(key => ({
      id: key,
      title: key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' ')
    }));
    const csvWriter = createCsvWriter({ path: filename, header: headers });
    await csvWriter.writeRecords(data);
    console.log(`Data saved to ${filename}`);
  }

  async generateReport(detailedProperties, actualFilename) {
    if (!detailedProperties || detailedProperties.length === 0) {
      console.log('\nNo properties to report.');
      return;
    }
    const total = detailedProperties.length;
    const residential = detailedProperties.filter(p => p.property_type === 'RESIDENTIAL');
    const residentialCount = residential.length;
    const ownerOccupied = residential.filter(p => p.address_match === 'OWNER_OCCUPIED').length;
    const likelyRented = residential.filter(p => p.address_match === 'LIKELY_RENTED').length;
    const commercial = detailedProperties.filter(p => p.property_type === 'COMMERCIAL').length;
    const vacantLand = detailedProperties.filter(p => p.property_type === 'VACANT_LAND').length;
    const other = total - residentialCount - commercial - vacantLand;
    const report = `
=== LOUDOUN COUNTY PROPERTY ANALYSIS ===

Total Properties: ${total}

PROPERTY TYPES:
Residential: ${residentialCount} (${((residentialCount/total)*100).toFixed(1)}%)
Commercial: ${commercial} (${((commercial/total)*100).toFixed(1)}%)
Vacant Land: ${vacantLand} (${((vacantLand/total)*100).toFixed(1)}%)
Other (HOA, Industrial, etc.): ${other} (${((other/total)*100).toFixed(1)}%)

RESIDENTIAL OCCUPANCY ANALYSIS:
Total Residential Properties: ${residentialCount}
Owner Occupied: ${ownerOccupied} (${residentialCount > 0 ? ((ownerOccupied/residentialCount)*100).toFixed(1) : 0}%)
Likely Rented: ${likelyRented} (${residentialCount > 0 ? ((likelyRented/residentialCount)*100).toFixed(1) : 0}%)

Note: Occupancy analysis only applies to residential properties.
Commercial, vacant land, and HOA properties are marked as "N/A".

Data saved to: ${actualFilename || CONFIG.detailedCsv}
    `;
    console.log(report);
    const reportFilename = await this.getUniqueFilename('property_report.txt');
    await fs.writeFile(reportFilename, report);
    console.log(`Report saved to ${reportFilename}`);
  }

  async close() {
    if (this.browser) {
      await this.browser.close();
    }
  }
}

// Main execution
async function main() {
  const scraper = new LoudounScraper();
  
  try {
    await scraper.initialize();
    
    // Phase 1: Collect all properties
    await scraper.runPhase1();
    
    // Check if Phase 1 was successful
    if (scraper.allProperties.length > 0) {
      // Phase 2: Get detailed addresses
      const result = await scraper.runPhase2();
      
      // Generate report
      if (result && result.properties) {
        await scraper.generateReport(result.properties, result.filename);
      }
    } else {
      console.log('\nPhase 1 collected no properties. Skipping Phase 2.');
    }
    
  } catch (error) {
    console.error('Error:', error);
    // Try to save whatever data we have
    if (scraper.allProperties.length > 0) {
      await scraper.generateStopReport();
    }
  } finally {
    await scraper.close();
  }
}

// Run the scraper
if (require.main === module) {
  main();
}

module.exports = LoudounScraper