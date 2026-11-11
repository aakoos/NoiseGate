const { renderGreeting } = require('../src/greeting');

test('greets by name', () => {
  expect(renderGreeting(undefined, { name: 'Ada' })).toBe('Hello Ada!');
});
