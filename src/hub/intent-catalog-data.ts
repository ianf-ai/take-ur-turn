/** Intent-only metadata extends the same catalog outside the frozen Host source closure. */
import { RECORD_CATALOG as BASE_CATALOG } from './record-catalog-data.js';
import type { RecordCatalog } from '../protocol/record-catalog.js';

export const RECORD_CATALOG: RecordCatalog = {
  ...BASE_CATALOG,
  intent_parameters: [
    { name: 'task_id', shape: 'string', required: true, meaning: '任务标识；project 不提供任务意图，请用显式发布' },
    { name: 'role', shape: 'string', required: true, meaning: '当前作者角色；标签不是人工授权' },
    { name: 'intent', shape: 'string', required: true, meaning: 'read 指引动作的 intent；机器据日志选择形式' },
    { name: 'outcome', shape: 'string', required: false, meaning: '作者选择的真实结论；有结论的动作必须填写，不会默认' },
    { name: 'targets', shape: 'string-array', required: false, meaning: '明确选择 read 的 action id 或回应义务 id；唯一目标时可省，多项表示共同回应' },
    { name: 'primary_target', shape: 'string', required: false, meaning: '多目标中主要引用的目标 id；无唯一主引用时报歧义' },
    { name: 'fields', shape: 'object', required: true, meaning: '目录声明的作者输入，以字段末段为键；禁止机械键和未知键；不生成正文、提交或证据' },
    { name: 'expected_version', shape: 'integer', required: true, meaning: '上次 read 的 basis_version；同一写队列内核对真实记录末版，过期零写入' },
    { name: 'catalog_version', shape: 'string', required: true, meaning: '上次 read 的 catalog_version；目录变化须重读，不自动重试' },
    { name: 'agent', shape: 'string', required: false, meaning: '可选的自述 agent 身份' },
    { name: 'model', shape: 'string', required: false, meaning: '可选的自述 model 身份' },
  ],
  fields: [...BASE_CATALOG.fields,
    { path: 'input.code_changed', shape: 'boolean', meaning: '作者声明本轮是否有代码改动；意图构造输入，不写入记录', source: 'author', required: 'form' },
    { path: 'input.no_code_reason', shape: 'nonempty-string', meaning: '无代码改动的原因，须在作者正文中原文说明；意图构造输入，不写入记录', source: 'author', required: 'optional' },
    { path: 'payload.response_refs', shape: 'version-array', meaning: '明确一并回应的其他来源版本；由多目标选择组装，不替代主要引用', source: 'machine', required: 'optional' },
  ],
  forms: BASE_CATALOG.forms.map(form => ({ ...form,
    ...(form.fields.some(path => BASE_CATALOG.fields.some(field => field.path === path && field.required === 'code-change')) ? {
      fields: [...form.fields, 'input.code_changed', 'input.no_code_reason'],
      code_evidence: { changed: 'code_changed', reason: 'no_code_reason' },
    } : {}),
  })),
};
