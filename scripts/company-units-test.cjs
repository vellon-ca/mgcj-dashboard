// Logic test for src/lib/companyUnits.ts and the unit placeholders in the
// locale files, same approach as trail-test.cjs.
// Run: node scripts/company-units-test.cjs
const path = require('path'), fs = require('fs'), os = require('os')
const ROOT = path.resolve(__dirname, '..')
const mod = (n) => require(path.join(ROOT, 'node_modules', n))
const ts = mod('typescript'), i18next = mod('i18next')
const React = mod('react'), { renderToStaticMarkup } = mod('react-dom/server')
const { Trans, I18nextProvider } = mod('react-i18next')
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'units-'))
for (const f of ['companyMoney', 'companyUnits'])
  fs.writeFileSync(path.join(OUT, f + '.js'),
    ts.transpileModule(fs.readFileSync(path.join(ROOT, `src/lib/${f}.ts`), 'utf8'),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText)
const u = require(path.join(OUT, 'companyUnits.js')), { moneyVars } = require(path.join(OUT, 'companyMoney.js'))

let fail = 0
const eq = (n, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want)
  if (!good) fail++
  console.log((good ? 'PASS ' : 'FAIL ') + n + (good ? '' : ` :: got ${JSON.stringify(got)}`))
}

// As the columns store them: rates numeric(14,6), weight numeric(5,1).
const stored = (n, d) => Number(n.toFixed(d))
const badRates = () => { const b = []; for (let c = 0; c <= 2000; c++) if (u.rateFromKm(stored(u.rateToKm(c / 100), 6)) !== c / 100) b.push(c / 100); return b }
const badWeights = (max) => { const b = []; for (let w = 0.5; w <= max; w += 0.5) if (u.weightFromKg(stored(u.weightToKg(w), 1)) !== w) b.push(w); return b }

u.setCompanyUnits('km', 'CA')
eq('km rate untouched', [u.rateToKm(1.8), u.rateFromKm(1.8)], [1.8, 1.8])
eq('km distance', u.formatDistance(3400), '3.4 km')
eq('km circle', u.defaultCircleMetres(), 2000)
eq('kg reads back', badWeights(15), [])
u.setCompanyUnits('mi', 'US')
eq('every per-mile rate to 20.00 reads back', badRates(), [])
eq('a rate with three decimals reads back', u.rateFromKm(u.rateToKm(2.875)), 2.875)
eq('miles', u.formatDistance(3400), '2.1 mi')
eq('mile circle shows as 1.0', u.formatDistance(u.defaultCircleMetres()), '1.0 mi')
eq('every weight to 33 lb reads back', badWeights(33), [])
eq('15 kg limit is 33 lb, and fits it', [u.weightFromKg(15), u.weightToKg(33) <= 15], [33, true])
u.setCompanyUnits('mi', 'GB')
eq('UK: miles but kg', [u.formatDistance(1609.344), u.weightUnit()], ['1.0 mi', 'kg'])

const json = (l) => JSON.parse(fs.readFileSync(path.join(ROOT, `src/i18n/locales/${l}.json`), 'utf8'))
const i = i18next.createInstance()
i.init({ resources: { en: { translation: json('en') }, fr: { translation: json('fr') } }, lng: 'en', fallbackLng: 'en',
  showSupportNotice: false, interpolation: { escapeValue: false, defaultVariables: moneyVars } })
const trans = (l) => { i.changeLanguage(l); return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: i },
  React.createElement(Trans, { i18nKey: 'settings.pricingSubtitle', components: { s: React.createElement('strong') } }))) }

u.setCompanyUnits('km', 'CA')
eq('en, Canada', [i.t('settings.ratePerKm'), i.t('common.perKm'), i.t('picker.driveTime', { mins: 5, dist: '3.4' }), i.t('courier.maxWeightHint', { max: 15 }), trans('en')],
  ['Rate per km', '/km', '5 min · 3.4 km', 'Up to 15 kg. Your insurer may set a lower limit.', 'Fare estimates shown to passengers: <strong>base fare + (km × rate)</strong>'])
eq('fr, Canada', [i.t('settings.ratePerKm', { lng: 'fr' }), i.t('courier.perKm', { lng: 'fr' }), trans('fr')],
  ['Tarif au kilomètre', 'Tarif au km', 'Estimations de tarif affichées aux passagers : <strong>tarif de base + (km × tarif)</strong>'])
u.setCompanyUnits('mi', 'US')
eq('en, US', [i.t('settings.ratePerKm', { lng: 'en' }), i.t('common.perKm'), i.t('activity.rateChange', { lng: 'en', from: '2.00', to: '3.00' }), i.t('courier.maxWeightHint', { lng: 'en', max: 33 }), trans('en')],
  ['Rate per mile', '/mi', 'Rate $2.00 → $3.00/mi', 'Up to 33 lb. Your insurer may set a lower limit.', 'Fare estimates shown to passengers: <strong>base fare + (mile × rate)</strong>'])
eq('fr, US', [i.t('settings.ratePerKm', { lng: 'fr' }), i.t('courier.perKm', { lng: 'fr' })], ['Tarif au mille', 'Tarif au mille'])

process.exit(fail ? 1 : 0)
