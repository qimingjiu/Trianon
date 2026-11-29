import test from 'node:test';
import assert from 'node:assert/strict';
import { startCodex, startClaude } from './native.mjs';

function harness(reply) {
  const sent = [], text = [], approvals = [], events = [];
  let receive;
  return {
    sent, text, approvals, events,
    emit(msg) { return receive(msg); },
    context: {cwd:process.cwd(), executable:'fixture',onText:t => text.push(t),
      onEvent:e => events.push(e), onApproval:async q => { approvals.push(q); return 'deny'; }},
    connect(_cmd,_args,_cwd,handler,closed) {
      receive = handler;
      return { send(message) {
        sent.push(message);
        const result = reply?.(message);
        if (result) queueMicrotask(() => void receive({id:message.id,result}));
      }, close:closed };
    },
  };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('Codex uses account model, streams once, and forwards scoped approvals',async () => {
  const h = harness(({method}) => ({
    initialize:{}, 'thread/start':{thread:{id:'one'}, model:'desktop',modelProvider:'openai'},
    'account/read':{account:{type:'chatgpt'}}, 'model/list':{data:[{model:'account-model',isDefault:true}]},
    'turn/start':{turn:{id:'turn-one'}}, 'turn/interrupt':{},
  })[method]);
  const agent = await startCodex(h.context,h.connect);
  const pending = agent.prompt('hello');
  await tick();
  assert.equal(h.sent.find(m => m.method === 'turn/start').params.model,'account-model');
  await h.emit({method:'item/agentMessage/delta',params:{threadId:'one',itemId:'i',delta:'ok'}});
  await h.emit({method:'item/completed',params:{threadId:'one',item:{id:'i',type:'agentMessage',text:'ok'}}});
  await h.emit({id:12,method:'item/commandExecution/requestApproval',params:{command:'test',cwd:'/workspace'}});
  assert.ok(h.approvals[0].description.includes('test'));
  assert.deepEqual(h.sent.at(-1),{id:12,result:{decision:'decline'}});
  await agent.cancel();
  assert.equal(h.sent.at(-1).method,'turn/interrupt');
  await h.emit({method:'turn/completed',params:{threadId:'one',turn:{status:'interrupted'}}});
  await pending;
  assert.deepEqual(h.text,['ok']);
  agent.close();
});

test('Claude preserves input, streams once and returns host permission decision',async () => {
  const h = harness();
  const agent = await startClaude(h.context,h.connect);
  const done = agent.prompt('line one\nline two');
  await tick();
  assert.equal(h.sent[0].message.content,'line one\nline two');
  await h.emit({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'hello'}}});
  await h.emit({type:'assistant',message:{content:[{type:'text',text:'hello'}]}});
  await h.emit({type:'control_request',request_id:'ask',request:{subtype:'can_use_tool',tool_name:'Edit',input:{file:'message'}}});
  assert.equal(h.sent.at(-1).response.response.behavior,'deny');
  await h.emit({type:'result',subtype:'success'});
  await done;
  const failure = agent.prompt('follow up');
  await tick();
  await h.emit({type:'result',subtype:'error_during_execution',is_error:true,result:'Account unavailable'});
  await assert.rejects(failure,/Account unavailable/);
  assert.deepEqual(h.text,['hello']);
  agent.close();
});
