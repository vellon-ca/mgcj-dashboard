// Logic test for src/lib/companyCountry.ts, same approach as trail-test.cjs.
// Run: node scripts/company-country-test.cjs
const path = require('path'), fs = require('fs'), os = require('os')
const ROOT = path.resolve(__dirname, '..')
const ts = require(path.join(ROOT, 'node_modules/typescript'))
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'country-'))
const src = fs.readFileSync(path.join(ROOT, 'src/lib/companyCountry.ts'), 'utf8')
fs.writeFileSync(path.join(OUT, 'c.js'),
  ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText)
const c = require(path.join(OUT, 'c.js'))

let fail = 0
const eq = (n, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want)
  if (!good) fail++
  console.log((good ? 'PASS ' : 'FAIL ') + n + (good ? '' : ` :: got ${JSON.stringify(got)}`))
}

eq('Canada by default', c.searchCountries(), ['ca'])
eq('Canada dropped', c.stripCountry('12 Main St, Kentville, NS B4N 1J5, Canada'), '12 Main St, Kentville, NS B4N 1J5')
eq('other country kept', c.stripCountry('Detroit, MI, USA'), 'Detroit, MI, USA')
eq('no comma untouched', c.stripCountry('Canada'), 'Canada')
eq('street named after the country kept', c.stripCountry('5 Canada St, Halifax, NS'), '5 Canada St, Halifax, NS')
c.setCompanyCountry('US')
eq('US dropped', c.stripCountry('Detroit, MI, USA'), 'Detroit, MI')
eq('US dropped in French', c.stripCountry('Detroit, MI, États-Unis'), 'Detroit, MI')
c.setCompanyCountry('GB')
eq('UK searches Ireland too', c.searchCountries(), ['gb', 'ie'])
eq('city picker is home only', c.homeCountry(), 'gb')
eq('Ireland kept for a UK company', c.stripCountry('Dublin Airport, Co. Dublin, Ireland'), 'Dublin Airport, Co. Dublin, Ireland')
c.setCompanyCountry('IE')
eq('Northern Ireland is not Ireland', c.stripCountry('Newry, Northern Ireland'), 'Newry, Northern Ireland')
c.setCompanyCountry('ZZ')
eq('unknown country falls back', c.searchCountries(), ['ca'])

const center = { lat: 52.27, lng: -113.81 } // Red Deer
eq('no box without a place', c.searchBox({ bounds: null, center, source: 'neutral' }), null)
const b = c.searchBox({ bounds: null, center, source: 'city' })
const near = (p) => p.lat < b.north && p.lat > b.south && p.lng < b.east && p.lng > b.west
eq('Red Deer box holds Red Deer, not Kentville', [near(center), near({ lat: 45.08, lng: -64.5 })], [true, false])
const wide = c.searchBox({ bounds: { north: 53, south: 52.2, east: -113.7, west: -113.9 }, center, source: 'areas' })
eq('a larger area widens the box', wide.north, 53)

process.exit(fail ? 1 : 0)
