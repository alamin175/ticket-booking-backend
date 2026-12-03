// All operators, films, artists and events below are fictional demo data.
const img = (name) => `/uploads/seed/${name}.jpg`

export const categories = [
  { type: 'BUS', slug: 'bus', name: 'Bus Tickets', description: 'Comfortable intercity coaches with live seat selection, boarding points and instant tickets.', imageUrl: img('bus') },
  { type: 'TRAIN', slug: 'train', name: 'Train Tickets', description: 'Choose your coach and seat on intercity trains across the country.', imageUrl: img('train') },
  { type: 'MOVIE', slug: 'movies', name: 'Movie Tickets', description: 'Pick your cinema, showtime and the perfect seat for the latest releases.', imageUrl: img('cinema') },
  { type: 'CONCERT', slug: 'concerts', name: 'Concert Tickets', description: 'Front row to the back lawn: live music nights in every mood.', imageUrl: img('hearts') },
  { type: 'EVENT', slug: 'events', name: 'Events & Entertainment', description: 'Comedy, theatre, conferences, food festivals and sport.', imageUrl: img('confetti') },
]

export const stations = [
  ['Gabtoli Bus Terminal', 'Dhaka', 'BUS'],
  ['Dampara Bus Terminal', 'Chattogram', 'BUS'],
  ["Cox's Bazar Central", "Cox's Bazar", 'BUS'],
  ['Kadamtali Terminal', 'Sylhet', 'BUS'],
  ['Shiroil Terminal', 'Rajshahi', 'BUS'],
  ['Sonadanga Terminal', 'Khulna', 'BUS'],
  ['Dhaka Central Railway', 'Dhaka', 'TRAIN'],
  ['Chattogram Railway', 'Chattogram', 'TRAIN'],
  ['Sylhet Railway', 'Sylhet', 'TRAIN'],
  ['Rajshahi Railway', 'Rajshahi', 'TRAIN'],
].map(([name, city, mode]) => ({ name, city, mode }))

const dhakaBoarding = [['BOARDING', 'Gabtoli Counter', 0], ['BOARDING', 'Kalabagan Counter', 25], ['BOARDING', 'Arambagh Counter', 50]]
const bus = (from, to, distanceKm, durationMin, drops) => ({
  mode: 'BUS', from, to, distanceKm, durationMin,
  stops: [...dhakaBoarding, ...drops.map((name, i) => ['DROPPING', name, durationMin - (drops.length - 1 - i) * 20])],
})
const G = 'Gabtoli Bus Terminal'
export const routes = [
  bus(G, "Cox's Bazar Central", 395, 600, ['Link Road', 'Kolatoli Beach', "Cox's Bazar Central"]),
  bus(G, 'Dampara Bus Terminal', 255, 360, ['AK Khan', 'GEC Circle', 'Dampara Counter']),
  bus(G, 'Kadamtali Terminal', 240, 380, ['Humayun Rashid Square', 'Kadamtali Counter']),
  bus(G, 'Shiroil Terminal', 250, 350, ['Baneshwar', 'Shiroil Counter']),
  bus(G, 'Sonadanga Terminal', 220, 300, ['Phultala', 'Sonadanga Counter']),
  {
    mode: 'BUS', from: "Cox's Bazar Central", to: G, distanceKm: 395, durationMin: 600,
    stops: [['BOARDING', "Cox's Bazar Central", 0], ['BOARDING', 'Kolatoli Beach', 15], ['DROPPING', 'Arambagh Counter', 560], ['DROPPING', 'Gabtoli Counter', 600]],
  },
  { mode: 'TRAIN', from: 'Dhaka Central Railway', to: 'Chattogram Railway', distanceKm: 320, durationMin: 315, stops: [['BOARDING', 'Dhaka Central', 0], ['BOARDING', 'Dhaka Airport Station', 25], ['DROPPING', 'Feni Junction', 225], ['DROPPING', 'Chattogram', 315]] },
  { mode: 'TRAIN', from: 'Dhaka Central Railway', to: 'Sylhet Railway', distanceKm: 319, durationMin: 400, stops: [['BOARDING', 'Dhaka Central', 0], ['BOARDING', 'Dhaka Airport Station', 25], ['DROPPING', 'Sreemangal', 300], ['DROPPING', 'Sylhet', 400]] },
  { mode: 'TRAIN', from: 'Dhaka Central Railway', to: 'Rajshahi Railway', distanceKm: 343, durationMin: 345, stops: [['BOARDING', 'Dhaka Central', 0], ['BOARDING', 'Dhaka Airport Station', 25], ['DROPPING', 'Ishwardi Bypass', 270], ['DROPPING', 'Rajshahi', 345]] },
]

const business = { name: 'Main Deck', seatClass: 'Business', rows: 9, cols: 3, aisles: [1] }
const economy = { name: 'Main Deck', seatClass: 'Economy', rows: 10, cols: 4, aisles: [2] }
const train = [
  { name: 'Coach KA', seatClass: 'AC Chair', rows: 10, cols: 4, aisles: [2] },
  { name: 'Coach KHA', seatClass: 'First Class', rows: 8, cols: 3, aisles: [1] },
  { name: 'Coach GA', seatClass: 'Standard', rows: 12, cols: 5, aisles: [2] },
]
const comfort = ['Wi-Fi', 'Air conditioning', 'USB charging', 'Blanket']
const basic = ['Air conditioning', 'Water bottle']

// price maps seat class to BDT; times are departures in local time.
export const transport = [
  { route: 0, title: "Dhaka to Cox's Bazar", tagline: 'Sleep through the night, wake up at the beach', image: 'beach', operator: 'Shapla Express', vehicle: 'Volvo B11R Business', amenities: comfort, sections: [business], price: { Business: 2200 }, times: ['21:30'], featured: true, trending: true },
  { route: 1, title: 'Dhaka to Chattogram', tagline: 'Port city in six comfortable hours', image: 'city', operator: 'Meghna Line', vehicle: 'Scania K410 AC', amenities: comfort, sections: [economy], price: { Economy: 950 }, times: ['07:30', '23:00'], trending: true },
  { route: 2, title: 'Dhaka to Sylhet', tagline: 'Through the tea country', image: 'hills', operator: 'Surma Coaches', vehicle: 'Hino 1J Plus', amenities: basic, sections: [economy], price: { Economy: 800 }, times: ['08:00', '22:30'], trending: true },
  { route: 3, title: 'Dhaka to Rajshahi', tagline: 'The silk city, direct', image: 'highway', operator: 'Padma Travels', vehicle: 'Hyundai Universe', amenities: comfort, sections: [business], price: { Business: 1400 }, times: ['09:00'] },
  { route: 4, title: 'Dhaka to Khulna', tagline: 'Gateway to the Sundarbans', image: 'forest', operator: 'Rupsha Paribahan', vehicle: 'Ashok Leyland AC', amenities: basic, sections: [economy], price: { Economy: 750 }, times: ['07:00', '15:00'] },
  { route: 5, title: "Cox's Bazar to Dhaka", tagline: 'The easy ride home', image: 'bus-night', operator: 'Shapla Express', vehicle: 'Volvo B9R Business', amenities: comfort, sections: [business], price: { Business: 2100 }, times: ['20:30'] },
  { route: 6, title: 'Port City Intercity', tagline: 'Dhaka to Chattogram by rail', image: 'train', operator: 'National Intercity Rail', vehicle: 'Intercity Rake 701', amenities: ['Dining car', 'Air conditioning'], sections: train, price: { 'AC Chair': 855, 'First Class': 1180, Standard: 405 }, times: ['07:45'], featured: true, trending: true },
  { route: 7, title: 'Tea Valley Intercity', tagline: 'Dhaka to Sylhet by rail', image: 'mountains', operator: 'National Intercity Rail', vehicle: 'Intercity Rake 739', amenities: ['Dining car'], sections: train, price: { 'AC Chair': 720, 'First Class': 980, Standard: 375 }, times: ['06:20'] },
  { route: 8, title: 'Silk Line Intercity', tagline: 'Dhaka to Rajshahi by rail', image: 'traveler', operator: 'National Intercity Rail', vehicle: 'Intercity Rake 753', amenities: ['Dining car'], sections: train, price: { 'AC Chair': 770, 'First Class': 1050, Standard: 390 }, times: ['14:40'] },
]

export const hall = [
  { name: 'Front', seatClass: 'Regular', rows: 4, cols: 12, aisles: [3, 9] },
  { name: 'Middle', seatClass: 'Premium', rows: 3, cols: 12, aisles: [3, 9] },
  { name: 'Back', seatClass: 'Recliner', rows: 1, cols: 8, aisles: [4] },
]

export const venues = [
  { name: 'Lumen Cineplex', type: 'CINEMA', city: 'Dhaka', address: 'Level 8, Panthapath', imageUrl: img('cinema'), screens: ['Screen 1', 'Screen 2'] },
  { name: 'Harbour Cinemas', type: 'CINEMA', city: 'Chattogram', address: 'GEC Circle', imageUrl: img('audience'), screens: ['Hall A', 'Hall B'] },
  { name: 'Riverside Open Air', type: 'CONCERT_HALL', city: 'Dhaka', address: 'Hatirjheel Lakeside', imageUrl: img('festival') },
  { name: 'Aurora Arena', type: 'CONCERT_HALL', city: 'Dhaka', address: 'Purbachal Sector 4', imageUrl: img('neon') },
  { name: 'Bayfront Amphitheatre', type: 'CONCERT_HALL', city: 'Chattogram', address: 'Patenga Beach Road', imageUrl: img('goldstage') },
  { name: 'Meridian Convention Centre', type: 'EVENT_SPACE', city: 'Dhaka', address: 'Agargaon', imageUrl: img('conference') },
  { name: 'Old Town Playhouse', type: 'EVENT_SPACE', city: 'Dhaka', address: 'Segunbagicha', imageUrl: img('theatre') },
  { name: 'Teagarden Grounds', type: 'EVENT_SPACE', city: 'Sylhet', address: 'Airport Road', imageUrl: img('hills') },
]

export const movies = [
  { title: 'The Last Orbit', tagline: 'Home is 400 kilometres down', image: 'orbit', genre: 'Science fiction', language: 'English', ageRating: 'PG-13', durationMin: 138, trending: true, featured: true, text: 'When a routine repair leaves one engineer stranded on a failing station, a ground crew of strangers has nine hours to bring them home.' },
  { title: 'Castle of Whispers', tagline: 'Some doors should stay shut', image: 'castle', genre: 'Mystery', language: 'English', ageRating: 'PG-13', durationMin: 116, trending: true, text: 'An archivist takes a winter job cataloguing a remote castle and discovers that the letters are still being answered.' },
  { title: 'Monsoon Letters', tagline: 'Every storm carries a story', image: 'nightsky', genre: 'Drama', language: 'Bangla', ageRating: 'PG', durationMin: 124, trending: true, text: 'Two pen friends who have never met agree to find each other during the longest monsoon in living memory.' },
  { title: 'Into the Green', tagline: 'The forest remembers', image: 'forest', genre: 'Adventure', language: 'Bangla', ageRating: 'PG', durationMin: 109, text: 'A forest ranger and their estranged sibling follow a vanished expedition deep into the mangroves.' },
  { title: 'Midnight Reel', tagline: 'The final screening never ended', image: 'projector', genre: 'Thriller', language: 'English', ageRating: 'R', durationMin: 102, trending: true, text: 'The last projectionist in the city finds an unlabelled reel showing events that have not happened yet.' },
  { title: 'Still Waters', tagline: 'Sail until the map runs out', image: 'horizon', genre: 'Drama', language: 'Bangla', ageRating: 'PG', durationMin: 131, text: 'A retired boat builder sets out on one last voyage with a grandchild who has never seen the sea.' },
]

// tiers: [name, price, capacity, description]
const concertTiers = [['VIP Front Stage', 4500, 60, 'Front stage access and lounge'], ['Gold', 2500, 180, 'Raised centre zone'], ['Silver', 1500, 300, 'Side zones'], ['General', 800, 600, 'Open standing area']]
export const concerts = [
  { title: 'Neon Skyline Live', tagline: 'Synth anthems under a thousand lights', image: 'neon', venue: 'Aurora Arena', genre: 'Electronic', days: [9, 10], at: '19:00', featured: true, trending: true, organizer: 'Pulse Presents' },
  { title: 'Riverside Music Festival', tagline: 'Two stages, one long sunset', image: 'festival', venue: 'Riverside Open Air', genre: 'Festival', days: [16], at: '16:00', featured: true, trending: true, organizer: 'Riverside Collective' },
  { title: 'Golden Hour Sessions', tagline: 'Folk and fusion by the bay', image: 'sunburst', venue: 'Bayfront Amphitheatre', genre: 'Folk fusion', days: [6, 20], at: '17:30', organizer: 'Bayfront Live' },
  { title: 'Velvet Mic: Jazz Night', tagline: 'Standards, smoke and saxophones', image: 'retro-mic', venue: 'Aurora Arena', genre: 'Jazz', days: [4], at: '20:00', organizer: 'Pulse Presents' },
  { title: 'Echoes of the Delta', tagline: 'The stadium rock reunion', image: 'bluelive', venue: 'Riverside Open Air', genre: 'Rock', days: [24], at: '18:30', trending: true, organizer: 'Riverside Collective' },
].map((c) => ({ ...c, tiers: concertTiers, durationMin: 210 }))

export const events = [
  { title: 'Future Stack 2027', tagline: 'A two-day conference for builders', image: 'conference', venue: 'Meridian Convention Centre', genre: 'Conference', days: [18, 19], at: '09:00', durationMin: 480, featured: true, organizer: 'Future Stack', tiers: [['Student Pass', 500, 150, 'Valid student ID required'], ['Standard Pass', 1500, 250, 'All talks and lunch'], ['Workshop Pass', 3000, 60, 'Talks plus a hands-on workshop']] },
  { title: 'Laugh Out Loud Friday', tagline: 'Six comics, one microphone', image: 'mic', venue: 'Old Town Playhouse', genre: 'Comedy', days: [5, 12], at: '20:00', durationMin: 120, trending: true, organizer: 'Open Mic Dhaka', tiers: [['Standard', 600, 120, 'Unreserved seating'], ['Front Table', 1200, 24, 'Table seating near the stage']] },
  { title: 'Shadows on Red', tagline: 'A contemporary dance drama', image: 'theatre', venue: 'Old Town Playhouse', genre: 'Theatre', days: [7, 8], at: '19:00', durationMin: 110, organizer: 'Playhouse Company', tiers: [['Balcony', 500, 80, 'Upper level'], ['Stalls', 900, 120, 'Ground level']] },
  { title: 'Smoke & Spice Food Fest', tagline: 'Forty grills, one weekend', image: 'food', venue: 'Teagarden Grounds', genre: 'Food festival', days: [13, 14], at: '12:00', durationMin: 540, trending: true, organizer: 'Sylhet Food Guild', tiers: [['Entry', 300, 800, 'Entry only'], ['Tasting Pass', 1100, 200, 'Entry and eight tasting coupons']] },
  { title: 'City Canvas Art Fair', tagline: 'Independent painters and printmakers', image: 'art', venue: 'Meridian Convention Centre', genre: 'Art', days: [10, 11], at: '11:00', durationMin: 480, organizer: 'City Canvas', tiers: [['Day Entry', 200, 500, 'Single day'], ['Collector Preview', 1500, 50, 'Early access and catalogue']] },
  { title: 'Sunrise 10K Run', tagline: 'Run the city before it wakes', image: 'track', venue: 'Teagarden Grounds', genre: 'Sport', days: [22], at: '06:00', durationMin: 240, organizer: 'Run Sylhet', tiers: [['5K Runner', 600, 300, 'Race kit included'], ['10K Runner', 900, 300, 'Race kit and finisher medal']] },
]

export const people = ['Nadia Rahman', 'Tanvir Hasan', 'Farhana Islam', 'Imran Chowdhury', 'Sadia Akter', 'Rafiq Ahmed', 'Maliha Karim', 'Arif Hossain', 'Nusrat Jahan', 'Sabbir Khan', 'Tasnim Ferdous', 'Zahid Mahmud']

export const reviewTexts = [
  [5, 'Picking seats on the live map took seconds and the QR ticket scanned first time.'],
  [5, 'Smooth booking from start to finish. The boarding point details were spot on.'],
  [4, 'Great experience overall and the PDF ticket was handy with no signal at the gate.'],
  [5, 'Love that the seats are held while you pay. No more losing them at checkout.'],
  [4, 'Clear prices and easy cancellation. My refund status was visible the whole time.'],
  [5, 'Everything in one place: the bus, the concert and a film on the same weekend.'],
  [4, 'Comfortable trip and on time. Would book this one again.'],
  [5, 'Brilliant night. Entry was quick and the zone was exactly as described.'],
]

export const coupons = (now) => {
  const inDays = (n) => new Date(now + n * 86400000)
  return [
    { code: 'WELCOME10', description: '10% off your first booking, up to BDT 300', type: 'PERCENTAGE', value: 10, maxDiscount: 300, usageLimit: 1000, expiresAt: inDays(180) },
    { code: 'TICKETLY200', description: 'BDT 200 off orders over BDT 1,500', type: 'FIXED', value: 200, minPurchase: 1500, usageLimit: 500, perUserLimit: 2, expiresAt: inDays(90) },
    { code: 'WEEKEND25', description: '25% off, up to BDT 500', type: 'PERCENTAGE', value: 25, maxDiscount: 500, minPurchase: 800, usageLimit: 50, expiresAt: inDays(30) },
    { code: 'EXPIRED50', description: 'Expired coupon for testing', type: 'PERCENTAGE', value: 50, expiresAt: inDays(-5) },
    { code: 'PAUSED15', description: 'Inactive coupon for testing', type: 'PERCENTAGE', value: 15, isActive: false },
  ]
}
