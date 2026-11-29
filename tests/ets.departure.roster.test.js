'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkRoster } = require('../src/utils/etsDeparture');
const link = { spedvUserId: '22', spedvName: 'Beispiel' };
const active = { id: '1', userName: 'Andere', inSped: true, spedition: { id: '42' } };
for (const [title, rows, blocked] of [
 ['Leere Antwort sperrt', [], true], ['Unlesbare Zeile sperrt', [active, {}], true],
 ['Aktiv unter anderem Namen sperrt', [active, { ...active, id:'22', userName:'Neu' }], true],
 ['Unklare Mitgliedschaft sperrt', [active, {id:'22', userName:'Neu'}], true],
 ['Wiederverwendeter Name sperrt', [active, {...active,id:'3',userName:'Beispiel'}], true],
 ['Gültige Liste ohne Ziel erlaubt Vorschau', [active], false],
 ['Expliziter Austritt erlaubt Vorschau', [active, {...active, id:'22', inSped:false}], false]
]) test(title, () => { const run = () => checkRoster(rows, link, '42'); if (blocked) assert.throws(run); else assert.doesNotThrow(run); });
