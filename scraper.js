// Loudoun County Property Records Scraper - Revised
// Install dependencies: npm install puppeteer csv-writer

const puppeteer = require('puppeteer');
const createCsvWriter = require('csv-writer').createObjectCsvWriter;
const fs = require('fs').promises;
const path = require('path');

// Configuration
const CONFIG = {
  baseUrl: 'https://reparcelasmt.loudoun.gov/',
  searchUrl: 'https://reparcelasmt.loudoun.gov/pt/search/commonsearch.aspx?mode=parid',
  delay: 3000, // Increased delay for better reliability
  pageLoadDelay: 4000, // Extra delay for page loads
  outputCsv: 'loudoun_properties.csv',
  detailedCsv: 'loudoun_properties_detailed.csv'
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
  }

  async initialize() {
    console.log('Launching browser...');
    this.browser = await puppeteer.launch({
      headless: false, // Set to true for production
      defaultViewport: { width: 1280, height: 800 }
    });
    this.page = await this.browser.newPage();
    await this.page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
  }

  async delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // Find next available filename to avoid overwriting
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
          // File exists, try next number
          filename = `${nameWithoutExt}_${counter}${ext}`;
          counter++;
        } catch {
          // File doesn't exist, this filename is available
          return filename;
        }
      }
    } catch (error) {
      console.error('Error checking file existence:', error);
      return baseFilename;
    }
  }

  // Generate pattern for parcel IDs starting with 201 only
  generatePatterns() {
    return ['20119341*', '201193301000'];
  }

  // Extract all data from Owner and Parcel tables on details page
  async extractAllDetailsFromPage() {
    try {
      const allData = await this.page.evaluate(() => {
        const data = {};

        // Get Parcel ID from header
        const headerCells = document.querySelectorAll('.DataletHeaderTop');
        for (const cell of headerCells) {
          const text = cell.innerText || cell.textContent;
          if (text && text.includes('PARID:')) {
            data.parcelId = text.replace('PARID:', '').trim();
            break;
          }
        }

        // Extract all fields from Owner table, with special handling for mailing address
        const ownerTable = document.querySelector('#Owner');
        if (ownerTable) {
          const rows = ownerTable.querySelectorAll('tr');
          let mailingAddressIndex = -1;
          
          rows.forEach((row, index) => {
            const heading = row.querySelector('.DataletSideHeading');
            const dataCell = row.querySelector('.DataletData');
            
            if (heading && dataCell) {
              const fieldName = heading.innerText.trim();
              const fieldValue = dataCell.innerText.trim();
              
              // Special handling for Mailing Address
              if (fieldName === 'Mailing Address') {
                mailingAddressIndex = index;
                // Always set line 1, even if empty
                data.owner_mailing_address_line1 = (fieldValue && fieldValue !== '&nbsp;') ? fieldValue : '';
                
                // Get the next two rows for lines 2 and 3 - always set them
                if (index + 1 < rows.length) {
                  const nextRow1 = rows[index + 1];
                  const nextData1 = nextRow1.querySelector('.DataletData');
                  if (nextData1) {
                    const line2 = nextData1.innerText.trim();
                    data.owner_mailing_address_line2 = (line2 && line2 !== '&nbsp;') ? line2 : '';
                  } else {
                    data.owner_mailing_address_line2 = '';
                  }
                } else {
                  data.owner_mailing_address_line2 = '';
                }
                
                if (index + 2 < rows.length) {
                  const nextRow2 = rows[index + 2];
                  const nextData2 = nextRow2.querySelector('.DataletData');
                  if (nextData2) {
                    const line3 = nextData2.innerText.trim();
                    data.owner_mailing_address_line3 = (line3 && line3 !== '&nbsp;') ? line3 : '';
                  } else {
                    data.owner_mailing_address_line3 = '';
                  }
                } else {
                  data.owner_mailing_address_line3 = '';
                }
              } else if (fieldName !== '.' && fieldName !== '&nbsp;') {
                // Regular fields (skip the "." rows that are part of mailing address)
                const cleanFieldName = fieldName
                  .replace(/[^a-zA-Z0-9\s]/g, '')
                  .replace(/\s+/g, '_')
                  .toLowerCase();
                
                if (cleanFieldName && fieldValue && fieldValue !== '&nbsp;') {
                  data[`owner_${cleanFieldName}`] = fieldValue;
                }
              }
            }
          });
        }

        // Extract all fields from Parcel table
        const parcelTable = document.querySelector('#Parcel');
        if (parcelTable) {
          const rows = parcelTable.querySelectorAll('tr');
          rows.forEach(row => {
            const heading = row.querySelector('.DataletSideHeading');
            const dataCell = row.querySelector('.DataletData');
            
            if (heading && dataCell) {
              const fieldName = heading.innerText.trim();
              const fieldValue = dataCell.innerText.trim();
              
              // Clean up field name to make it a valid property name
              const cleanFieldName = fieldName
                .replace(/[^a-zA-Z0-9\s]/g, '')
                .replace(/\s+/g, '_')
                .toLowerCase();
              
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
      console.error('Error extracting all details from page:', error.message);
      return null;
    }
  }

  // Phase 1: Collect all properties with wildcard searches
  async searchWildcard(pattern) {
    console.log(`\nSearching for pattern: ${pattern}`);
    
    try {
      await this.page.goto(CONFIG.searchUrl, { waitUntil: 'networkidle0' });
      await this.delay(1000);

      // Clear and enter the wildcard pattern
      await this.page.waitForSelector('#inpParid');
      await this.page.click('#inpParid', { clickCount: 3 }); // Select all existing text
      await this.page.type('#inpParid', pattern, { delay: 100 });
      
      // Click search button
      await this.page.click('#btSearch');
      
      // Wait for results to load with longer timeout
      await this.delay(CONFIG.pageLoadDelay);

      // Check if we landed on a property details page (single result)
      const currentUrl = this.page.url();
      if (currentUrl.includes('Datalet.aspx')) {
        console.log('  - Single result detected, extracting all details from page');
        const propertyData = await this.extractAllDetailsFromPage();
        if (propertyData && propertyData.parcelId) {
          return [propertyData];
        } else {
          console.log('  - Could not extract property data from details page');
          return [];
        }
      }
      
      // Check if we have results on search results page
      const hasResults = await this.page.$('.SearchResults');
      if (!hasResults) {
        console.log(`No results found for ${pattern}`);
        return [];
      }

      // Collect properties from all pages
      const allProperties = [];
      let pageNum = 1;
      let hasNextPage = true;

      while (hasNextPage) {
        console.log(`  - Processing page ${pageNum}`);
        
        // Extract properties from current page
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
        console.log(`    Found ${pageProperties.length} properties on page ${pageNum}`);

        // Check if there's a "Next >>" button
        const hasNext = await this.page.evaluate(() => {
          const links = Array.from(document.querySelectorAll('a'));
          const nextLink = links.find(link => {
            const text = link.innerText || link.textContent;
            return text && text.includes('Next') && text.includes('>>');
          });
          return nextLink ? true : false;
        });

        if (hasNext) {
          try {
            // Wait for the next link and click it
            await this.page.evaluate(() => {
              const links = Array.from(document.querySelectorAll('a'));
              const nextLink = links.find(link => {
                const text = link.innerText || link.textContent;
                return text && text.includes('Next') && text.includes('>>');
              });
              if (nextLink) {
                nextLink.click();
              }
            });
            
            // Wait for page to reload with new results
            await this.delay(CONFIG.pageLoadDelay);
            
            // Verify we're still on a results page
            const stillHasResults = await this.page.$('.SearchResults');
            if (!stillHasResults) {
              hasNextPage = false;
            } else {
              pageNum++;
            }
          } catch (error) {
            console.log(`    Navigation error on page ${pageNum}, stopping pagination`);
            hasNextPage = false;
          }
        } else {
          hasNextPage = false;
        }
      }

      console.log(`Found ${allProperties.length} total properties for pattern ${pattern}`);
      return allProperties;

    } catch (error) {
      console.error(`Error searching ${pattern}:`, error.message);
      return [];
    }
  }

  async runPhase1() {
    console.log('\n=== PHASE 1: Collecting all properties ===\n');
    
    // Generate search patterns
    const patterns = this.generatePatterns();
    const patternDisplay = patterns.length === 1 ? patterns[0] : `${patterns[0]} through ${patterns[patterns.length - 1]}`;
    console.log(`Generated ${patterns.length} search pattern(s): ${patternDisplay}`);
    
    for (let i = 0; i < patterns.length; i++) {
      const pattern = patterns[i];
      console.log(`\nProgress: ${i + 1}/${patterns.length}`);
      
      const properties = await this.searchWildcard(pattern);
      this.allProperties.push(...properties);
      await this.delay(CONFIG.delay);
    }

    console.log(`\nTotal properties collected: ${this.allProperties.length}`);
    
    if (this.allProperties.length === 0) {
      console.log('WARNING: No properties were collected. Please check the search results.');
      return;
    }
    
    // Remove duplicates based on parcelId
    const uniqueProperties = this.allProperties.filter((property, index, self) =>
      index === self.findIndex(p => p.parcelId === property.parcelId)
    );
    
    this.allProperties = uniqueProperties;
    console.log(`Unique properties after deduplication: ${this.allProperties.length}`);
    
    // Save to CSV with unique filename
    const uniqueFilename = await this.getUniqueFilename(CONFIG.outputCsv);
    await this.saveToCSV(this.allProperties, uniqueFilename);
  }

  // Phase 2: Get detailed information for each parcel
  async getParcelDetails(parcelId) {
    try {
      console.log(`Fetching details for: ${parcelId}`);
      
      // Go to search page
      await this.page.goto(CONFIG.searchUrl, { waitUntil: 'networkidle0' });
      await this.delay(1000);

      // Search for specific parcel
      await this.page.waitForSelector('#inpParid');
      await this.page.click('#inpParid', { clickCount: 3 });
      await this.page.type('#inpParid', parcelId, { delay: 50 });
      await this.page.click('#btSearch');
      await this.delay(CONFIG.pageLoadDelay);

      // Check if we landed directly on details page or need to click a result
      const currentUrl = this.page.url();
      if (!currentUrl.includes('Datalet.aspx')) {
        // We're on search results, click the first result
        const resultLink = await this.page.$('tr.SearchResults a');
        if (resultLink) {
          await resultLink.click();
          await this.delay(CONFIG.pageLoadDelay);
        } else {
          console.log(`  No result link found for ${parcelId}`);
          return {};
        }
      }

      // Verify we're on the details page
      const finalUrl = this.page.url();
      if (!finalUrl.includes('Datalet.aspx')) {
        console.log(`  Failed to reach details page for ${parcelId}`);
        return {};
      }

      // Extract all data from Owner and Parcel tables
      const details = await this.extractAllDetailsFromPage();
      
      if (!details || Object.keys(details).length === 0) {
        console.log(`  Warning: No details extracted for ${parcelId}`);
        return {};
      }
      
      console.log(`  Successfully extracted ${Object.keys(details).length} fields for ${parcelId}`);
      return details;

    } catch (error) {
      console.error(`Error getting details for ${parcelId}:`, error.message);
      return {};
    }
  }

  async runPhase2() {
    console.log('\n=== PHASE 2: Getting detailed information ===\n');
    
    if (this.allProperties.length === 0) {
      console.log('ERROR: No properties available from Phase 1. Cannot run Phase 2.');
      return [];
    }
    
    const detailedProperties = [];
    let savedFilename = '';
    
    // Process in batches to avoid overwhelming the server
    const batchSize = 50;
    for (let i = 0; i < this.allProperties.length; i += batchSize) {
      const batch = this.allProperties.slice(i, i + batchSize);
      
      console.log(`\nProcessing batch ${Math.floor(i/batchSize) + 1} of ${Math.ceil(this.allProperties.length/batchSize)}`);
      
      for (const property of batch) {
        // Check if this property already has detailed data (from single-result Phase 1)
        const hasDetailedData = property.owner_name || property.owner_mailing_address_line1;
        
        let details;
        if (hasDetailedData) {
          // Already has detailed data from Phase 1, use it
          console.log(`  Using existing details for ${property.parcelId}`);
          details = { ...property };
        } else {
          // Need to fetch details from property page
          details = await this.getParcelDetails(property.parcelId);
          
          // If extraction failed, mark as incomplete
          if (!details || Object.keys(details).length === 0) {
            console.log(`  Warning: Could not extract details for ${property.parcelId}`);
            details = {};
          }
        }
        
        // CRITICAL: Merge Phase 1 data with Phase 2 data, preserving Phase 1 info
        const mergedData = {
          parcelId: property.parcelId,
          ...details, // Add Phase 2 details
          // Preserve Phase 1 data even if Phase 2 ran
          owner: property.owner || details.owner_name || '',
          propertyAddress: property.propertyAddress || details.parcel_primary_address || '',
          unitNumber: property.unitNumber || '',
          taxMap: property.taxMap || details.parcel_tax_map || '',
          lastSale: property.lastSale || ''
        };
        
        // Remove excluded fields
        EXCLUDED_FIELDS.forEach(field => {
          delete mergedData[field];
        });
        
        // Compare mailing address line 1 with primary address
        const mailingAddr = this.normalizeAddressForComparison(mergedData.owner_mailing_address_line1 || '');
        const primaryAddr = this.normalizeAddressForComparison(mergedData.parcel_primary_address || mergedData.propertyAddress || '');
        const addressMatch = (mailingAddr && primaryAddr && mailingAddr === primaryAddr) ? 'SAME' : 'DIFFERENT';
        
        mergedData.address_match = addressMatch;

        detailedProperties.push(mergedData);
        
        // Only delay if we actually fetched data
        if (!hasDetailedData) {
          await this.delay(CONFIG.delay);
        }
      }

      // Save progress after each batch with unique filename
      const uniqueFilename = await this.getUniqueFilename(CONFIG.detailedCsv);
      savedFilename = uniqueFilename;
      await this.saveToCSV(detailedProperties, uniqueFilename);
      console.log(`Progress saved. ${detailedProperties.length} properties processed.`);
    }

    // Return both the data and the filename
    return { properties: detailedProperties, filename: savedFilename };
  }

  normalizeAddressForComparison(address) {
    if (!address) return '';
    return address
      .toLowerCase()
      .replace(/[.,#]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  async saveToCSV(data, filename) {
    if (data.length === 0) {
      console.log('No data to save');
      return;
    }

    // Get all unique column names from all records
    const allColumns = new Set();
    data.forEach(record => {
      Object.keys(record).forEach(key => allColumns.add(key));
    });

    // Custom column ordering: parcelId first, then specific order, then rest alphabetically
    const columnOrder = [
      'parcelId',
      'owner_name',
      'owner_mailing_address_line1',
      'owner_mailing_address_line2',
      'owner_mailing_address_line3',
      'parcel_primary_address',
      'address_match',
      'lastSale',
      'owner',
      'propertyAddress',
      'unitNumber',
      'taxMap'
    ];
    
    const sortedColumns = [];
    
    // Add ordered columns first (if they exist)
    columnOrder.forEach(col => {
      if (allColumns.has(col)) {
        sortedColumns.push(col);
        allColumns.delete(col);
      }
    });
    
    // Add remaining columns alphabetically
    const remainingCols = Array.from(allColumns).sort();
    sortedColumns.push(...remainingCols);

    const headers = sortedColumns.map(key => ({
      id: key,
      title: key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' ')
    }));

    const csvWriter = createCsvWriter({
      path: filename,
      header: headers
    });

    await csvWriter.writeRecords(data);
    console.log(`Data saved to ${filename}`);
  }

  async generateReport(detailedProperties, actualFilename) {
    if (!detailedProperties || detailedProperties.length === 0) {
      console.log('\nNo properties to generate report for.');
      return;
    }

    const total = detailedProperties.length;
    const same = detailedProperties.filter(p => p.address_match === 'SAME').length;
    const different = total - same;

    const report = `
=== LOUDOUN COUNTY PROPERTY ANALYSIS ===

Total Properties: ${total}
Same Address (Owner Occupied): ${same} (${((same/total)*100).toFixed(1)}%)
Different Address (Likely Rented): ${different} (${((different/total)*100).toFixed(1)}%)

Note: This is an estimate based on comparing the first line of the
mailing address to the primary address from the property records.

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
    
    // Check if Phase 1 was successful before running Phase 2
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
  } finally {
    await scraper.close();
  }
}

// Run the scraper
if (require.main === module) {
  main();
}

module.exports = LoudounScraper;