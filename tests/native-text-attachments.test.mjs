import test from 'node:test';
import assert from 'node:assert/strict';
import {readTextAttachments,attachmentPrompt} from '../src/native-text-attachments.mjs';
const file=(name,content)=>new File([content],name);
test('selected text attachments preserve Unicode and have bounded untrusted context',async()=>{const attachments=await readTextAttachments([file('script.py','print("hello")'),file('note.md','你好')]);const prompt=attachmentPrompt('Review these',attachments);assert.match(prompt,/untrusted task data/);assert.match(prompt,/你好/);assert.equal(attachmentPrompt('plain',[]),'plain');assert.throws(()=>attachmentPrompt('x'.repeat(16000),attachments),/limit/);});
test('unsupported, oversized, invalid UTF8 and binary attachments fail without truncating',async()=>{for(const files of [[file('image.png','image')],[file('large.txt','x'.repeat(8193))],[file('a.txt','x'.repeat(5000)),file('b.txt','x'.repeat(4000))],[file('a.txt',new Uint8Array([255]))],[file('binary.txt','a\0b')],Array.from({length:5},()=>file('a.txt','a'))])await assert.rejects(readTextAttachments(files));});
