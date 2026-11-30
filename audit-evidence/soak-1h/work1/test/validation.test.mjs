import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  validateName,
  validateEmail,
  validateMessage,
  validateField,
  validateForm,
  isValidForm
} = require('../js/main.js');

test('validateName rejects empty and too-short values', () => {
  assert.equal(validateName(''), 'Please enter your name.');
  assert.equal(validateName('   '), 'Please enter your name.');
  assert.equal(validateName('A'), 'Name must be at least 2 characters.');
});

test('validateName accepts valid values', () => {
  assert.equal(validateName('Al'), '');
  assert.equal(validateName('  Ada Lovelace  '), '');
});

test('validateEmail rejects empty and malformed values', () => {
  assert.equal(validateEmail(''), 'Please enter your email address.');
  assert.equal(validateEmail('   '), 'Please enter your email address.');
  assert.equal(validateEmail('not-an-email'), 'Please enter a valid email address.');
  assert.equal(validateEmail('a@b'), 'Please enter a valid email address.');
  assert.equal(validateEmail('a b@example.com'), 'Please enter a valid email address.');
  assert.equal(validateEmail('a@b.c'), 'Please enter a valid email address.');
});

test('validateEmail accepts valid values', () => {
  assert.equal(validateEmail('ada@example.com'), '');
  assert.equal(validateEmail('  ada@example.co.uk  '), '');
});

test('validateMessage rejects empty and too-short values', () => {
  assert.equal(validateMessage(''), 'Please enter a message.');
  assert.equal(validateMessage('   '), 'Please enter a message.');
  assert.equal(validateMessage('too short'), 'Message must be at least 10 characters.');
});

test('validateMessage accepts valid values', () => {
  assert.equal(validateMessage('Hello there!'), '');
  assert.equal(validateMessage('  Hello there, friend.  '), '');
});

test('validateField dispatches to the right validator', () => {
  assert.equal(validateField('name', ''), 'Please enter your name.');
  assert.equal(validateField('email', 'bad'), 'Please enter a valid email address.');
  assert.equal(validateField('message', 'hi'), 'Message must be at least 10 characters.');
  assert.equal(validateField('unknown', 'anything'), '');
});

test('validateForm returns only the failing fields', () => {
  const errors = validateForm({ name: 'A', email: 'bad', message: 'hi' });
  assert.deepEqual(Object.keys(errors).sort(), ['email', 'message', 'name']);

  const partial = validateForm({ name: 'Ada', email: 'ada@example.com', message: 'hi' });
  assert.deepEqual(partial, { message: 'Message must be at least 10 characters.' });
});

test('isValidForm reflects the combined result', () => {
  assert.equal(isValidForm({ name: 'Ada', email: 'ada@example.com', message: 'Hello there!' }), true);
  assert.equal(isValidForm({ name: '', email: 'ada@example.com', message: 'Hello there!' }), false);
  assert.equal(isValidForm({}), false);
});
