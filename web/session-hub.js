import { openConversationImport } from './conversation-import.js';

const en = () => document.documentElement.lang?.toLowerCase().startsWith('en');
function node(tag, text, css, attrs = {}) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (css) el.className = css;
  for (const [k,v] of Object.entries(attrs)) el.setAttribute(k,v);
  return el;
}
function button(text, fn, primary=false) {
  const el=node('button',text,'btn sm'+(primary?' primary':''),{type:'button'});
  el.addEventListener('click', async e=>{
    e.preventDefault();
    el.disabled=true;
    try{ await fn(); }
    catch(error){const out=el.closest('dialog')?.querySelector('[role=alert]'); if(out)out.textContent=error.message;}
    finally{el.disabled=false;}
  });
  return el;
}
function modal(title){
  const box=node('dialog',null,'mesh-session-dialog',{'aria-label':title});
  const header=node('div',null,'mesh-session-row');
  header.append(node('h2',title),button(en()?'Close':'关闭',()=>box.close()));
  const body=node('div',null,'mesh-session-body');
  const error=node('div',null,'mesh-session-error',{role:'alert'});
  box.append(header,body,error);
  box.addEventListener('close',()=>box.remove(),{once:true});
  document.body.append(box);
  box.showModal();
  return {box,body,error};
}
const hint=t=>node('p',t,'field-hint');
export function importFromFile(onConfirm){
  return openConversationImport({onConfirm,locale:en()?'en':'zh'});
}
export function chooseDiscussionMember(adapter, onChoose){
  const {box,body}=modal(en()?'Invite a model':'邀请其他模型');
  body.append(hint(en()?'This member uses shared project context. Its previous provider chats are not imported. Metered models require confirmation before sending.':'新成员会收到项目共享资料，不会自动读到平台旧聊天。按量计费成员需在发送前确认。'));
  const account=node('select',null,'select-input',{'aria-label':'Account'});
  const model=node('select',null,'select-input',{'aria-label':'Model'});
  const choices=adapter.getConnectedAccounts().filter(a=>a.status==='connected' && a.models?.length && a.providerId!=='mock');
  for(const a of choices)account.add(new Option((adapter.getProvider(a.providerId)?.name||a.providerId)+' · '+a.alias+(a.billingType==='payg'?' ($)':''),a.id));
  const sync=()=>{
    model.replaceChildren();
    const a=choices.find(a=>a.id===account.value);
    for(const m of a?.models||[])model.add(new Option(m.name||m.id,m.id));
  };
  account.addEventListener('change',sync);sync();
  if(!choices.length){body.append(hint(en()?'Connect a model in Accounts first.':'请先在账号中心连接一个模型。'));return;}
  body.append(account,model,button(en()?'Add to discussion':'加入讨论',()=>{
    const a=choices.find(a=>a.id===account.value);
    const m=a?.models.find(m=>m.id===model.value);
    if(!m)return;
    onChoose(a,m);box.close();
  },true));
}

export async function inspectAccount(adapter,id){
  const {box,body,error}=modal(en()?'Account and sessions':'账号与会话检测');
  const load=async()=>{
    body.replaceChildren(hint(en()?'Checking local status…':'正在查询登录状态及可接续的对话…'));
    error.textContent='';
    try{
      const r=await adapter.accountReadiness(id);
      if(!box.open)return;
      const labels=en()?{verified:'Local identity verified',configured:'Configured',missing:'Sign-in needed',unknown:'Unverified',mismatch:'Account changed'}:{verified:'本机登录已核对',configured:'已配置',missing:'需要授权',unknown:'无法确认',mismatch:'登录账号不匹配'};
      const count=r.sessionCount===null?(en()?'Unknown':'未确认'):r.sessionCount+(r.sessionCount===100?'+':'');
      const hist=r.latestSuccess?new Date(r.latestSuccess).toLocaleString():(en()?'No confirmed call':'没有可归属的成功记录');
      body.replaceChildren(node('strong',r.provider+' · '+labels[r.login]),hint(r.detail),
        node('p',r.native?(en()?'Resumable sessions listed: ':'可浏览的原会话 · ')+count:(en()?'Use an exported conversation or project notes.':'该连接不直接接续原会话。可通过导入历史或共享资料加入。')),
        hint((en()?'Most recent successful model call on this account · ':'该账号最近一次成功调用 · ')+hist),
        hint(en()?'No model calls are made. A listed session still needs a successful resume. Workspace permissions are checked separately.':'本次没有调用模型。列表可见不代表已成功续聊，文件和命令权限以执行工具检测为准。'));
    }catch(e){body.replaceChildren();error.textContent=e.message;}
    body.append(button(en()?'Check again':'重新检测',load));
  };
  await load();
}

export async function showSessionHub(adapter,id,afterStart){
  const {box,body,error}=modal(en()?'Sessions and project memory':'会话与项目记忆');
  body.append(hint(en()?'Checking sessions…':'正在核对已绑定会话…'));
  let data;
  try{data=await adapter.sessionHub(id,{action:'inspect'});}
  catch(e){error.textContent=e.message;body.replaceChildren();return;}
  if(!box.open)return;
  body.replaceChildren();
  if(data.sessions.length){
    body.append(node('strong',en()?'Original sessions':'已绑定的原会话'));
    for(const s of data.sessions){
      const row=node('div',null,'mesh-session-row');
      row.append(node('span',s.provider+' · '+s.title),node('strong',s.available?(en()?'Found':'已找到'):s.reason));
      body.append(row);
    }
    body.append(hint(en()?'Lookup only. Group turns share group history. A private turn stays with its recipient.':'这里只核对本机会话。小组共享讨论记录，定向消息只发给所选成员。原平台可能把单聊保存在该成员自己的历史里。'));
  }
  const title=node('input',null,'text-input',{maxlength:'160',placeholder:en()?'Source or title':'来源或标题'});
  const text=node('textarea',null,'textarea-input',{maxlength:'12000',rows:'7',placeholder:en()?'Paste decisions, constraints or a handoff…':'填写关键决定、约束或交接摘要…'});
  title.value=data.note.title;text.value=data.note.text;
  const consent=node('input',null,null,{type:'checkbox'});
  const label=node('label',null,'field-hint');
  label.append(consent,document.createTextNode(en()?' Share this text with project members on future requests.':' 同意以后发任务时把这些资料提供给本项目的 AI 成员。'));
  const actions=node('div',null,'mesh-session-row');
  const dirty=()=>title.value!==data.note.title||text.value!==data.note.text;
  const noteStatus=hint('');
  const update=()=>{noteStatus.textContent=(en()?'Characters · ':'字符 · ')+text.value.length+'/12000'+(dirty()?(en()?' · unsaved':' · 尚未保存'):'');consent.checked=false;};
  text.addEventListener('input',update);title.addEventListener('input',update);update();
  actions.append(button(en()?'Import history':'导入历史',()=>importFromFile(async n=>{title.value=n.title;text.value=n.text;update();text.focus();})),
    button(en()?'Save to project':'保存到当前项目',async()=>{
      if(!consent.checked)throw Error(en()?'Confirm sharing first.':'请先确认共享范围。');
      data.note=await adapter.sessionHub(id,{action:'save',revision:data.note.revision,title:title.value,text:text.value,confirm:true});
      title.value=data.note.title;text.value=data.note.text;update();
      error.textContent='';noteStatus.textContent=en()?'Saved':'已保存';
    },true));
  body.append(node('strong',en()?'Project reference':'项目共享资料'),hint(en()?'Edit before saving. Remove secrets. Save an empty field to clear this reference for future runs.':'先删去密码和私密信息。导入只会替换下方草稿。清空后保存可停止后续引用，已发送的历史仍由各平台保留。'),title,text,noteStatus,label,actions);
  if(data.sessions.length<2)return;
  body.append(node('strong',en()?'Develop with this team':'原对话协作开发'));
  if(!data.canDevelop){body.append(hint(en()?'Requires two available sessions and subscription members without fallback accounts.':'需要至少两场可用的原会话，全员使用订阅账号，不能设置备用账号。'));return;}
  const dir=node('input',null,'text-input',{placeholder:en()?'Git repository root':'Git 仓库根目录','aria-label':'Git'});
  dir.value=data.workspaceDir;
  const task=node('textarea',null,'textarea-input',{rows:'3',maxlength:'12000',placeholder:en()?'Describe one code change and how to test it':'填写本轮开发需求与验收条件'});
  const reviewer=node('select',null,'select-input',{'aria-label':en()?'Reviewer':'独立复核'});
  if(data.reviewer){reviewer.add(new Option(data.reviewer,''));reviewer.disabled=true;}
  else for(const m of data.members)reviewer.add(new Option((en()?'New review using ':'新建独立复核，使用 ')+m.name+(en()?' account':' 的账号'),m.id));
  const allow=node('input',null,null,{type:'checkbox'});
  const approval=node('label',null,'field-hint');
  approval.append(allow,document.createTextNode(en()?' Bind this Git folder to the project. Authorize this run to edit and test in an isolated copy, with separate review. Merge manually.':' 把此仓库绑定到项目，授权本轮在独立副本中修改和测试，并使用独立审查席位。合并由我确认。'));
  body.append(dir,task,reviewer,approval,button(en()?'Start isolated development':'开始隔离开发',async()=>{
    if(dirty())throw Error(en()?'Save or discard unsaved notes.':'请先保存或放弃未保存的共享资料。');
    if(!allow.checked||!dir.value.trim()||!task.value.trim())throw Error(en()?'Choose a folder, enter a task and confirm.':'请填写仓库和任务，并确认授权。');
    const r=await adapter.sessionHub(id,{action:'develop',confirm:true,workspaceDir:dir.value,prompt:task.value,revision:data.note.revision,reviewAs:reviewer.value});
    box.close();await afterStart(r.id);
  },true));
}
