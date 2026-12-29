/**
 * SPDX-FileCopyrightText: Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const config = require('config');
const events = require('events');
const util = require('util');

const cfgVisibilityTimeout = config.get('queue.visibilityTimeout');

// Process-wide bus shared between DocService and in-process FileConverter.
const queueBus = new events.EventEmitter();
queueBus.setMaxListeners(0);

function noop() {}

function TaskQueueMemory(opt_fnSimulateErrorResponse) {
  this.isClose = false;
  this.fnSimulateErrorResponse = opt_fnSimulateErrorResponse;
  this._timers = new Set();

  this._onTask = (data, ack, nack) => {
    if (!this.isClose) this.emit('task', data, ack, nack);
  };
  this._onResponse = (data, ack, nack) => {
    if (!this.isClose) this.emit('response', data, ack, nack);
  };
  this._onDead = (data, ack, nack) => {
    if (!this.isClose) this.emit('dead', data, ack, nack);
  };
}

util.inherits(TaskQueueMemory, events.EventEmitter);

TaskQueueMemory.CHANNEL_WAIT = 0;

TaskQueueMemory.prototype.init = function (
  _isAddTask,
  _isAddResponse,
  isAddTaskReceive,
  isAddResponseReceive,
  isEmitDead,
  _isAddDelayed,
  callback
) {
  if (isAddTaskReceive) {
    queueBus.on('task', this._onTask);
  }
  if (isAddResponseReceive) {
    queueBus.on('response', this._onResponse);
  }
  if (isEmitDead) {
    queueBus.on('dead', this._onDead);
  }
  if (callback) {
    setImmediate(() => callback(null));
  }
};

TaskQueueMemory.prototype.initPromise = function (
  isAddTask,
  isAddResponse,
  isAddTaskReceive,
  isAddResponseReceive,
  isEmitDead,
  isAddDelayed
) {
  return new Promise(resolve => {
    this.init(isAddTask, isAddResponse, isAddTaskReceive, isAddResponseReceive, isEmitDead, isAddDelayed, () => resolve());
  });
};

TaskQueueMemory.prototype.addTask = function (task) {
  if (typeof task?.setVisibilityTimeout === 'function') {
    task.setVisibilityTimeout(cfgVisibilityTimeout);
  }
  const payload = JSON.stringify(task);
  let attempts = 0;
  const dispatch = () => {
    if (this.isClose) return;
    const nack = () => {
      if (!this.isClose && attempts < 5) {
        attempts += 1;
        const timer = setTimeout(dispatch, 500);
        if (timer.unref) timer.unref();
        this._timers.add(timer);
      }
    };
    queueBus.emit('task', payload, noop, nack);
  };
  setImmediate(dispatch);
  return Promise.resolve();
};

TaskQueueMemory.prototype.addResponse = function (task) {
  const payload = JSON.stringify(task);
  const isDeliveryLive = () => !this.isClose;
  setImmediate(() => {
    if (!this.isClose) {
      queueBus.emit('response', payload, noop, isDeliveryLive);
    }
  });
  return Promise.resolve();
};

TaskQueueMemory.prototype.addDelayed = function (task, ttl) {
  const payload = JSON.stringify(task);
  const timer = setTimeout(() => {
    this._timers.delete(timer);
    if (!this.isClose) {
      queueBus.emit('dead', payload, noop, noop);
    }
  }, Math.max(0, Number(ttl) || 0));
  if (timer.unref) timer.unref();
  this._timers.add(timer);
  return Promise.resolve();
};

TaskQueueMemory.prototype.close = function () {
  this.isClose = true;
  queueBus.removeListener('task', this._onTask);
  queueBus.removeListener('response', this._onResponse);
  queueBus.removeListener('dead', this._onDead);
  for (const timer of this._timers) {
    clearTimeout(timer);
  }
  this._timers.clear();
  return Promise.resolve();
};

TaskQueueMemory.prototype.closeOrWait = function () {
  return this.close();
};

TaskQueueMemory.prototype.healthCheck = function () {
  return Promise.resolve(!this.isClose);
};

module.exports = TaskQueueMemory;
