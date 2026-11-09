// oxlint-disable-next-line import/no-namespace
import * as ObsidianMock from './obsidian-mock';
import { mock } from 'bun:test';

void mock.module('obsidian', () => ObsidianMock);
