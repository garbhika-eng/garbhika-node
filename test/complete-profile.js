// Shared fixture: the fields an expert needs before being listed or booked.
export const completeFields = (user, overrides = {}) => ({
  user, headline: 'Prenatal expert', bio: 'Ten years supporting families.', city: 'Pune', languages: ['Hindi'],
  registration: 'REG-1234', yearsExp: 0, serviceTypes: ['guidance'],
  photo: { id: '4'.repeat(24), owner: user, width: 800, height: 800, uploadedAt: new Date('2030-01-01') },
  ...overrides,
})
