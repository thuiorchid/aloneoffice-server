/**
 * SPDX-FileCopyrightText: Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const events = require('events');
const util = require('util');

// Process-wide bus so all in-process subscribers share pub/sub messages.
const pubsubBus = new events.EventEmitter();
pubsubBus.setMaxListeners(0);

function PubsubMemory() {
  this.isClose = false;
  this._onMessage = msg => {
    if (!this.isClose) {
      this.emit('message', msg);
    }
  };
  pubsubBus.on('message', this._onMessage);
}

util.inherits(PubsubMemory, events.EventEmitter);

PubsubMemory.prototype.init = function (callback) {
  if (callback) {
    setImmediate(() => callback(null));
  }
};

PubsubMemory.prototype.initPromise = function () {
  return Promise.resolve();
};

PubsubMemory.prototype.publish = function (message) {
  const str = String(message);
  setImmediate(() => {
    pubsubBus.emit('message', str);
  });
  return Promise.resolve();
};

PubsubMemory.prototype.close = function () {
  this.isClose = true;
  pubsubBus.removeListener('message', this._onMessage);
  return Promise.resolve();
};

PubsubMemory.prototype.healthCheck = function () {
  return Promise.resolve(!this.isClose);
};

module.exports = PubsubMemory;
