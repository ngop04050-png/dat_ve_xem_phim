export const CURRENT_SEAT_PRICE = 30000
export const LEGACY_SEAT_PRICE = 95000

export const getBookingPriceDetails = (booking) => {
  const seatCount = Array.isArray(booking?.seats) ? booking.seats.length : 0
  if (!seatCount || !Number.isSafeInteger(booking.total) || booking.total <= 0) return null

  const inferredLegacySeatPrice = booking.total / seatCount
  const storedSeatPriceIsMissing = booking.seatPrice === undefined || booking.seatPrice === null
  const seatPrice = booking.seatPrice === CURRENT_SEAT_PRICE
    || booking.seatPrice === LEGACY_SEAT_PRICE
    ? booking.seatPrice
    : storedSeatPriceIsMissing
      && Number.isSafeInteger(inferredLegacySeatPrice)
      && inferredLegacySeatPrice === LEGACY_SEAT_PRICE
      ? LEGACY_SEAT_PRICE
      : null
  const total = seatCount * seatPrice

  if (
    seatPrice === null
    || !Number.isSafeInteger(total)
    || total <= 0
    || booking.total !== total
  ) {
    return null
  }

  return { seatCount, seatPrice, total }
}
