// Loudoun County Property Re-Processor - Fixes Missing Data
// Install dependencies: npm install puppeteer csv-writer papaparse
// Usage: node reprocess_parcels.js input.csv

const puppeteer = require('puppeteer');
const createCsvWriter = require('csv-writer').createObjectCsvWriter;
const Papa = require('papaparse');
const fs = require('fs').promises;
const path = require('path');

// Configuration
const CONFIG = {
  searchUrl: 'https://reparcelasmt.loudoun.gov/pt/search/commonsearch.aspx?mode=parid',
  delay: 3000,
  pageLoadDelay: 4000,
  outputCsv: 'reprocessed_properties.csv'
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

class ParcelReprocessor {
  constructor(inputFile) {
    this.inputFile = inputFile;
    this.browser = null;
    this.page = null;
    this.parcelsToProcess = [];
  }

  async initialize() {
    console.log('Launching browser...');
    this.browser = await puppeteer.launch({
      headless: false,
      defaultViewport: { width: 1280, height: 800 }
    });
    this.page = await this.browser.newPage();
    await this.page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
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

  async loadParcelsFromCSV() {
    console.log(`\nLoading parcels from ${this.inputFile}...`);
    
    try {
      const fileContent = await fs.readFile(this.inputFile, 'utf8');
      
      return new Promise((resolve, reject) => {
        Papa.parse(fileContent, {
          header: true,
          skipEmptyLines: true,
          dynamicTyping: true,
          complete: (results) => {
            console.log(`Loaded ${results.data.length} records from CSV`);
            
            // Filter for parcels that need reprocessing
            // (missing mailing address or other key fields)
            const needsReprocessing = results.data.filter(row => {
              const parcelId = row.ParcelId || row.parcelId;
              const mailingAddr = row['Owner mailing address line1'] || 
                                 row.owner_mailing_address_line1 || 
                                 row.Owner_mailing_address_line1;
              
              // Include if parcel ID exists and mailing address is missing/empty
              return parcelId && (!mailingAddr || mailingAddr.trim() === '');
            });
            
            console.log(`Found ${needsReprocessing.length} parcels needing reprocessing`);
            
            // Extract parcel IDs and preserve original data
            this.parcelsToProcess = needsReprocessing.map(row => ({
              parcelId: row.ParcelId || row.parcelId,
              originalData: row
            }));
            
            resolve(this.parcelsToProcess);
          },
          error: (error) => {
            reject(error);
          }
        });
      });
    } catch (error) {
      console.error('Error loading CSV:', error);
      throw error;
    }
  }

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

        // Extract all fields from Owner table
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
      console.error('Error extracting details:', error.message);
      return null;
    }
  }

  async getParcelDetails(parcelId) {
    try {
      console.log(`  Fetching details for: ${parcelId}`);
      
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
          console.log(`    No result link found for ${parcelId}`);
          return {};
        }
      }

      const finalUrl = this.page.url();
      if (!finalUrl.includes('Datalet.aspx')) {
        console.log(`    Failed to reach details page for ${parcelId}`);
        return {};
      }

      const details = await this.extractAllDetailsFromPage();
      
      if (!details || Object.keys(details).length === 0) {
        console.log(`    Warning: No details extracted for ${parcelId}`);
        return {};
      }
      
      console.log(`    Successfully extracted ${Object.keys(details).length} fields`);
      return details;

    } catch (error) {
      console.error(`  Error getting details for ${parcelId}:`, error.message);
      return {};
    }
  }

  normalizeAddressForComparison(address) {
    if (!address) return '';
    return address
      .toLowerCase()
      .replace(/[.,#]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  async reprocessParcels() {
    console.log('\n=== REPROCESSING PARCELS ===\n');
    
    if (this.parcelsToProcess.length === 0) {
      console.log('No parcels to reprocess.');
      return [];
    }
    
    const reprocessedData = [];
    
    for (let i = 0; i < this.parcelsToProcess.length; i++) {
      const { parcelId, originalData } = this.parcelsToProcess[i];
      
      console.log(`\nProcessing ${i + 1}/${this.parcelsToProcess.length}: ${parcelId}`);
      
      const details = await this.getParcelDetails(parcelId);
      
      // Merge original data with new details
      const mergedData = {
        ...originalData, // Start with original data
        ...details, // Overlay new details
        parcelId: parcelId // Ensure parcelId is preserved
      };
      
      // Remove excluded fields
      EXCLUDED_FIELDS.forEach(field => {
        delete mergedData[field];
      });
      
      // Calculate address match
      const mailingAddr = this.normalizeAddressForComparison(mergedData.owner_mailing_address_line1 || '');
      const primaryAddr = this.normalizeAddressForComparison(
        mergedData.parcel_primary_address || 
        mergedData.propertyAddress || 
        mergedData.PropertyAddress || ''
      );
      const addressMatch = (mailingAddr && primaryAddr && mailingAddr === primaryAddr) ? 'SAME' : 'DIFFERENT';
      
      mergedData.address_match = addressMatch;
      
      reprocessedData.push(mergedData);
      
      await this.delay(CONFIG.delay);
      
      // Save progress every 10 records
      if ((i + 1) % 10 === 0) {
        const tempFilename = await this.getUniqueFilename('temp_reprocessed.csv');
        await this.saveToCSV(reprocessedData, tempFilename);
        console.log(`  Checkpoint: Saved ${reprocessedData.length} records`);
      }
    }
    
    return reprocessedData;
  }

  async saveToCSV(data, filename) {
    if (data.length === 0) {
      console.log('No data to save');
      return;
    }

    // Get all unique column names
    const allColumns = new Set();
    data.forEach(record => {
      Object.keys(record).forEach(key => allColumns.add(key));
    });

    // Custom column ordering
    const columnOrder = [
      'parcelId', 'ParcelId',
      'owner_name', 'Owner name',
      'owner_mailing_address_line1', 'Owner mailing address line1',
      'owner_mailing_address_line2', 'Owner mailing address line2',
      'owner_mailing_address_line3', 'Owner mailing address line3',
      'parcel_primary_address', 'Parcel primary address',
      'address_match', 'Address match',
      'lastSale', 'LastSale',
      'owner', 'Owner',
      'propertyAddress', 'PropertyAddress',
      'unitNumber', 'UnitNumber',
      'taxMap', 'TaxMap'
    ];
    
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
      title: key
    }));

    const csvWriter = createCsvWriter({
      path: filename,
      header: headers
    });

    await csvWriter.writeRecords(data);
    console.log(`\nData saved to ${filename}`);
  }

  async close() {
    if (this.browser) {
      await this.browser.close();
    }
  }
}

// Main execution
async function main() {
  const inputFile = process.argv[2];
  
  if (!inputFile) {
    console.error('Usage: node reprocess_parcels.js <input.csv>');
    console.error('Example: node reprocess_parcels.js loudoun_properties_detailed.csv');
    process.exit(1);
  }
  
  const reprocessor = new ParcelReprocessor(inputFile);
  
  try {
    await reprocessor.initialize();
    await reprocessor.loadParcelsFromCSV();
    
    const reprocessedData = await reprocessor.reprocessParcels();
    
    if (reprocessedData.length > 0) {
      const outputFilename = await reprocessor.getUniqueFilename(CONFIG.outputCsv);
      await reprocessor.saveToCSV(reprocessedData, outputFilename);
      
      console.log(`\n=== REPROCESSING COMPLETE ===`);
      console.log(`Successfully reprocessed ${reprocessedData.length} parcels`);
      console.log(`Output saved to: ${outputFilename}`);
    } else {
      console.log('\nNo parcels were reprocessed.');
    }
    
  } catch (error) {
    console.error('Error:', error);
  } finally {
    await reprocessor.close();
  }
}

if (require.main === module) {
  main();
}

module.exports = ParcelReprocessor;