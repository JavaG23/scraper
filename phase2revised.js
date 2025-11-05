// Loudoun County Property Re-Processor - Fixes Missing Data
// Install dependencies: npm install puppeteer csv-writer papaparse
// Usage: node phase2.js input.csv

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
          dynamicTyping: false, // Changed to false to keep everything as strings
          complete: (results) => {
            console.log(`Loaded ${results.data.length} records from CSV`);
            
            // Filter for parcels that need reprocessing
            const needsReprocessing = results.data.filter(row => {
              // Try multiple possible column name variations
              const parcelId = row.ParcelId || row.parcelId || row.Parcelid || row.PARID;
              const mailingAddr = row['Owner mailing address line1'] || 
                                 row.owner_mailing_address_line1 || 
                                 row.Owner_mailing_address_line1 ||
                                 row['Owner Mailing Address Line1'];
              
              // Include if parcel ID exists and mailing address is missing/empty
              const hasMissingData = parcelId && (!mailingAddr || mailingAddr.trim() === '');
              
              if (hasMissingData) {
                console.log(`  Found missing data for parcel: ${parcelId}`);
              }
              
              return hasMissingData;
            });
            
            console.log(`Found ${needsReprocessing.length} parcels needing reprocessing`);
            
            // Extract parcel IDs and preserve original data
            this.parcelsToProcess = needsReprocessing.map(row => {
              const parcelId = row.ParcelId || row.parcelId || row.Parcelid || row.PARID;
              
              // Convert to string and ensure it's valid
              const parcelIdStr = String(parcelId || '').trim();
              
              return {
                parcelId: parcelIdStr,
                originalData: row
              };
            }).filter(item => item.parcelId !== ''); // Remove any with empty parcel IDs
            
            console.log(`Prepared ${this.parcelsToProcess.length} parcels for reprocessing`);
            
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
      // Ensure parcelId is a string
      const parcelIdStr = String(parcelId || '').trim();
      
      if (!parcelIdStr) {
        console.log(`    Invalid parcel ID: ${parcelId}`);
        return {};
      }
      
      console.log(`  Fetching details for: ${parcelIdStr}`);
      
      await this.page.goto(CONFIG.searchUrl, { waitUntil: 'networkidle0' });
      await this.delay(1000);

      // Wait for and clear the input field
      await this.page.waitForSelector('#inpParid', { visible: true });
      await this.page.click('#inpParid', { clickCount: 3 });
      await this.delay(500);
      
      // Type the parcel ID character by character
      await this.page.type('#inpParid', parcelIdStr, { delay: 100 });
      
      // Verify the value was entered
      const inputValue = await this.page.$eval('#inpParid', el => el.value);
      console.log(`    Input value: ${inputValue}`);
      
      if (inputValue !== parcelIdStr) {
        console.log(`    Warning: Input value mismatch. Expected: ${parcelIdStr}, Got: ${inputValue}`);
      }
      
      // Click search button
      await this.page.click('#btSearch');
      await this.delay(CONFIG.pageLoadDelay);

      const currentUrl = this.page.url();
      if (!currentUrl.includes('Datalet.aspx')) {
        // We're on search results, click the first result
        const resultLink = await this.page.$('tr.SearchResults a');
        if (resultLink) {
          await resultLink.click();
          await this.delay(CONFIG.pageLoadDelay);
        } else {
          console.log(`    No result link found for ${parcelIdStr}`);
          return {};
        }
      }

      const finalUrl = this.page.url();
      if (!finalUrl.includes('Datalet.aspx')) {
        console.log(`    Failed to reach details page for ${parcelIdStr}`);
        return {};
      }

      const details = await this.extractAllDetailsFromPage();
      
      if (!details || Object.keys(details).length === 0) {
        console.log(`    Warning: No details extracted for ${parcelIdStr}`);
        return {};
      }
      
      console.log(`    Successfully extracted ${Object.keys(details).length} fields`);
      return details;

    } catch (error) {
      console.error(`  Error getting details for ${parcelId}:`, error.message);
      console.error(`  Error stack:`, error.stack);
      return {};
    }
  }

  // Classify property type based on state use class and structure occupancy
  classifyPropertyType(stateUseClass, structureOccupancy) {
    const useClass = (stateUseClass || '').toLowerCase();
    const occupancy = (structureOccupancy || '').toLowerCase();
    
    let propertyType = 'UNKNOWN';
    let propertySubcategory = 'UNKNOWN';
    
    // Check for residential indicators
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
    } 
    else if (useClass.includes('multi') || useClass.includes('apartment')) {
      propertyType = 'RESIDENTIAL';
      propertySubcategory = 'MULTI_FAMILY';
    }
    else if (useClass.includes('condo')) {
      propertyType = 'RESIDENTIAL';
      propertySubcategory = 'CONDO';
    }
    // Check for commercial indicators
    else if (useClass.includes('commercial') || useClass.includes('office') || 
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
    }
    // Check for industrial
    else if (useClass.includes('industrial') || useClass.includes('manufacturing')) {
      propertyType = 'INDUSTRIAL';
      propertySubcategory = 'INDUSTRIAL';
    }
    // Check for agricultural
    else if (useClass.includes('agricultural') || useClass.includes('farm')) {
      propertyType = 'AGRICULTURAL';
      propertySubcategory = 'AGRICULTURAL';
    }
    // Check for vacant land
    else if (useClass.includes('vacant') || useClass.includes('land')) {
      propertyType = 'VACANT_LAND';
      propertySubcategory = 'VACANT';
    }
    
    return { propertyType, propertySubcategory };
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
      
      // Classify property type
      const { propertyType, propertySubcategory } = this.classifyPropertyType(
        mergedData.parcel_state_use_class || mergedData['Parcel state use class'],
        mergedData.parcel_structure_occupancy || mergedData['Parcel structure occupancy']
      );
      
      mergedData.property_type = propertyType;
      mergedData.property_subcategory = propertySubcategory;
      
      // Remove excluded fields
      EXCLUDED_FIELDS.forEach(field => {
        delete mergedData[field];
      });
      
      // Calculate address match - ONLY for residential properties
      const mailingAddr = this.normalizeAddressForComparison(mergedData.owner_mailing_address_line1 || '');
      const primaryAddr = this.normalizeAddressForComparison(
        mergedData.parcel_primary_address || 
        mergedData.propertyAddress || 
        mergedData.PropertyAddress ||
        mergedData['Parcel primary address'] || ''
      );
      
      let addressMatch;
      if (propertyType === 'RESIDENTIAL') {
        // Only check owner-occupied status for residential properties
        addressMatch = (mailingAddr && primaryAddr && mailingAddr === primaryAddr) ? 'OWNER_OCCUPIED' : 'LIKELY_RENTED';
      } else {
        // For commercial, vacant land, HOA, etc. - owner-occupied concept doesn't apply
        addressMatch = 'N/A';
      }
      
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
      'property_type', 'Property type',
      'property_subcategory', 'Property subcategory',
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
    console.error('Usage: node phase2.js <input.csv>');
    console.error('Example: node phase2.js loudoun_properties_detailed.csv');
    process.exit(1);
  }
  
  const reprocessor = new ParcelReprocessor(inputFile);
  
  try {
    await reprocessor.initialize();
    await reprocessor.loadParcelsFromCSV();
    
    if (reprocessor.parcelsToProcess.length === 0) {
      console.log('\nNo parcels with missing data found. All records appear complete!');
      await reprocessor.close();
      return;
    }
    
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
    console.error('Stack:', error.stack);
  } finally {
    await reprocessor.close();
  }
}

if (require.main === module) {
  main();
}

module.exports = ParcelReprocessor;
