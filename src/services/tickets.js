import PDFDocument from 'pdfkit'
import QRCode from 'qrcode'
import { ticketToken, readTicketToken } from '../lib/codes.js'
import { formatDateTime } from '../lib/dates.js'
import { prisma } from '../lib/prisma.js'

export const qrDataUrl = (code) => QRCode.toDataURL(ticketToken(code), { margin: 1, width: 320, errorCorrectionLevel: 'M' })

const seatText = (item) =>
  item.seatLabel ? `${item.sectionName} / ${item.seatLabel} (${item.tierName})` : item.tierName

export function placeLabel(booking) {
  const { listing, screen, vehicle } = booking.schedule
  if (listing.route) return `${listing.route.origin.name} to ${listing.route.destination.name}, ${vehicle?.operator.name} (${vehicle?.name})`
  if (screen) return `${screen.venue.name}, ${screen.name}, ${screen.venue.city}`
  return listing.venue ? `${listing.venue.name}, ${listing.venue.city}` : listing.city || ''
}

// The built-in PDF fonts only cover Latin-1, so other characters are dropped instead of printed as garbage.
const latin = (s) => String(s ?? '').replace(/[–—]/g, '-').replace(/[’‘]/g, "'").replace(/[^\x20-\xff]/g, '?')

function drawLogo(doc, x, y) {
  doc.save().roundedRect(x, y, 34, 34, 9).fill('#FFFFFF')
  doc.roundedRect(x + 7, y + 10, 20, 14, 3).fill('#6C4CF1')
  doc.circle(x + 7, y + 17, 2.8).fill('#FFFFFF').circle(x + 27, y + 17, 2.8).fill('#FFFFFF').restore()
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(20).text('Ticketly', x + 44, y + 8, { lineBreak: false })
}

function field(doc, label, value, x, y, width) {
  doc.fillColor('#8B8B9B').font('Helvetica').fontSize(8).text(label.toUpperCase(), x, y, { width, characterSpacing: 0.6 })
  doc.fillColor('#17152B').font('Helvetica-Bold').fontSize(11).text(latin(value), x, y + 12, { width, height: 30, ellipsis: true })
}

export async function ticketsPdf(booking) {
  const doc = new PDFDocument({ size: 'A4', margin: 0, autoFirstPage: false, info: { Title: `Ticketly ${booking.reference}` } })
  const chunks = []
  doc.on('data', (c) => chunks.push(c))
  const done = new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
  })

  const { listing, startsAt } = booking.schedule
  for (const [index, item] of booking.items.entries()) {
    if (!item.ticket) continue
    const qr = await QRCode.toBuffer(ticketToken(item.ticket.code), { margin: 1, width: 480 })
    doc.addPage({ size: 'A4', margin: 0 })
    doc.rect(0, 0, 595, 842).fill('#F6F5FB')
    doc.roundedRect(40, 50, 515, 600, 18).fill('#FFFFFF')
    doc.save().roundedRect(40, 50, 515, 600, 18).clip()
    const gradient = doc.linearGradient(40, 50, 555, 210)
    gradient.stop(0, '#6C4CF1').stop(1, '#8B5CF6')
    doc.rect(40, 50, 515, 160).fill(gradient).restore()
    drawLogo(doc, 66, 72)
    doc.fillColor('#FFFFFF').font('Helvetica').fontSize(9).text(`TICKET ${index + 1} OF ${booking.items.length}`, 350, 84, { width: 180, align: 'right' })
    doc.font('Helvetica-Bold').fontSize(23).text(latin(listing.title), 66, 128, { width: 460, height: 54, ellipsis: true })
    doc.font('Helvetica').fontSize(10).text(listing.type, 66, 186)

    field(doc, 'Date and time', formatDateTime(startsAt), 66, 236, 220)
    field(doc, listing.route ? 'Journey' : 'Venue', placeLabel(booking), 310, 236, 220)
    field(doc, listing.route ? 'Passenger' : 'Ticket holder', item.passengerName, 66, 292, 220)
    field(doc, 'Booked by', booking.contactName, 310, 292, 220)
    field(doc, item.seatLabel ? 'Seat' : 'Ticket type', seatText(item), 66, 348, 220)
    field(doc, 'Price paid for this ticket', `BDT ${item.unitPrice.toLocaleString('en-US')}`, 310, 348, 220)
    if (booking.boardingStop) field(doc, 'Boarding point', booking.boardingStop.name, 66, 404, 220)
    if (booking.droppingStop) field(doc, 'Dropping point', booking.droppingStop.name, 310, 404, 220)

    doc.moveTo(66, 456).lineTo(529, 456).dash(4, { space: 4 }).strokeColor('#D9D6EA').stroke().undash()
    doc.circle(40, 456, 11).fill('#F6F5FB').circle(555, 456, 11).fill('#F6F5FB')
    doc.image(qr, 66, 476, { width: 150 })
    field(doc, 'Booking ID', booking.reference, 246, 482, 140)
    field(doc, 'Ticket status', item.ticket.status, 400, 482, 130)
    field(doc, 'Ticket code', item.ticket.code, 246, 534, 140)
    field(doc, 'Booking total', `BDT ${booking.total.toLocaleString('en-US')}`, 400, 534, 130)
    doc.fillColor('#8B8B9B').font('Helvetica').fontSize(8.5)
      .text('Show this QR code at the entrance. It can be scanned once. Paid with a simulated demo payment; no real money was charged.', 246, 588, { width: 280 })
  }
  doc.end()
  return done
}

const ticketInclude = {
  verifiedBy: { select: { name: true } },
  item: {
    include: {
      booking: {
        include: {
          user: { select: { name: true, email: true } },
          schedule: {
            include: {
              listing: { include: { venue: true, route: { include: { origin: true, destination: true } } } },
              vehicle: { include: { operator: true } },
              screen: { include: { venue: true } },
            },
          },
        },
      },
    },
  },
}

const describe = (ticket) => ({
  code: ticket.code,
  status: ticket.status,
  usedAt: ticket.usedAt,
  verifiedBy: ticket.verifiedBy?.name || null,
  passenger: ticket.item.passengerName,
  seat: seatText(ticket.item),
  reference: ticket.item.booking.reference,
  customer: ticket.item.booking.user.name,
  title: ticket.item.booking.schedule.listing.title,
  type: ticket.item.booking.schedule.listing.type,
  startsAt: ticket.item.booking.schedule.startsAt,
  place: placeLabel(ticket.item.booking),
})

// Accepts a signed QR payload, or a bare ticket code typed by an administrator.
export async function verifyTicket(input, admin, checkIn) {
  const text = input.trim()
  const code = text.includes('.') ? readTicketToken(text) : text.toUpperCase()
  if (!code) return { result: 'INVALID', message: 'This QR code was not issued by Ticketly' }
  let ticket = await prisma.ticket.findUnique({ where: { code }, include: ticketInclude })
  if (!ticket) return { result: 'INVALID', message: 'No ticket matches this code' }
  if (ticket.status === 'CANCELLED') return { result: 'CANCELLED', message: 'This ticket was cancelled', ticket: describe(ticket) }
  if (ticket.status === 'USED') return { result: 'USED', message: 'This ticket has already been used', ticket: describe(ticket) }
  if (ticket.item.booking.schedule.endsAt < new Date()) return { result: 'EXPIRED', message: 'This event or journey has ended', ticket: describe(ticket) }
  if (!checkIn) return { result: 'VALID', message: 'Ticket is valid and unused', ticket: describe(ticket) }

  // The status condition makes check-in atomic: two scanners cannot both succeed.
  const { count } = await prisma.ticket.updateMany({
    where: { code, status: 'VALID' },
    data: { status: 'USED', usedAt: new Date(), verifiedById: admin.id },
  })
  ticket = await prisma.ticket.findUnique({ where: { code }, include: ticketInclude })
  if (!count) return { result: ticket.status, message: 'This ticket is no longer valid', ticket: describe(ticket) }
  return { result: 'CHECKED_IN', message: 'Entry approved', ticket: describe(ticket) }
}
