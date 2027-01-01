<template>
  <div id="tab-provider" class="tab-content" :class="{ active: activeTab === 'provider' }">
    <div v-if="status && !status.ready" class="danger-box mb-4">{{ trans.providerErr_keyMissing }}</div>
    <p class="text-muted text-sm mb-4">{{ trans.providerDesc }}</p>

    <form autocomplete="off" @submit.prevent="save">
      <div class="settings-section">
        <div class="section-title"><span>▸</span> RAKsmart</div>
        <div v-if="status?.raksmart.stopped" class="danger-box mb-4">
          {{ trans.providerStopped }} {{ errorText(status.raksmart.stopped) }}
        </div>
        <div class="settings-grid">
          <div class="form-group">
            <label class="form-label" for="provider-rak-username">{{ trans.providerAccount }}</label>
            <input
              id="provider-rak-username" v-model="raksmart.username" class="form-input" type="text"
              autocomplete="off" data-1p-ignore data-lpignore="true" spellcheck="false"
              :placeholder="filledText(status?.raksmart.filled)"
            >
          </div>
          <div class="form-group">
            <label class="form-label" for="provider-rak-password">{{ trans.providerPassword }}</label>
            <input
              id="provider-rak-password" v-model="raksmart.password" class="form-input" type="password"
              autocomplete="new-password" :placeholder="filledText(status?.raksmart.filled)"
            >
          </div>
        </div>
        <div v-for="(machine, index) in raksmart.machines" :key="`rak-${index}`" class="provider-machine">
          <div class="settings-grid">
            <div class="form-group">
              <label class="form-label" :for="`provider-rak-server-${index}`">{{ trans.providerServer }}</label>
              <select :id="`provider-rak-server-${index}`" v-model="machine.server_id" class="form-input">
                <option v-for="server in servers" :key="server.id" :value="server.id">{{ server.name }}</option>
              </select>
            </div>
            <div class="form-group">
              <label class="form-label" :for="`provider-rak-product-${index}`">{{ trans.providerProductId }}</label>
              <input
                :id="`provider-rak-product-${index}`" v-model.trim="machine.product_id" class="form-input"
                inputmode="numeric" :placeholder="trans.providerProductIdTip"
              >
            </div>
          </div>
          <div class="provider-machine-footer">
            <span class="text-sm" :class="resultClass(machine.result)">{{ resultText(machine.result) }}</span>
            <button type="button" class="btn btn-sm" @click="raksmart.machines.splice(index, 1)">{{ trans.providerRemove }}</button>
          </div>
        </div>
        <div class="provider-actions">
          <button type="button" class="btn" @click="raksmart.machines.push({ server_id: '', product_id: '' })">+ {{ trans.providerAdd }}</button>
          <button type="button" class="btn btn-red" :disabled="busy || !status?.raksmart.filled" @click="clear('raksmart')">{{ trans.providerClear }}</button>
        </div>
      </div>

      <div class="settings-section">
        <div class="section-title"><span>▸</span> RackNerd</div>
        <div v-for="(machine, index) in racknerd.machines" :key="`rn-${index}`" class="provider-machine">
          <div class="settings-grid">
            <div class="form-group">
              <label class="form-label" :for="`provider-rn-server-${index}`">{{ trans.providerServer }}</label>
              <select :id="`provider-rn-server-${index}`" v-model="machine.server_id" class="form-input">
                <option v-for="server in servers" :key="server.id" :value="server.id">{{ server.name }}</option>
              </select>
            </div>
            <div class="form-group">
              <label class="form-label" :for="`provider-rn-key-${index}`">{{ trans.providerApiKey }}</label>
              <input
                :id="`provider-rn-key-${index}`" v-model="machine.key" class="form-input" type="password"
                autocomplete="new-password" :placeholder="filledText(machine.filled)"
              >
            </div>
            <div class="form-group">
              <label class="form-label" :for="`provider-rn-hash-${index}`">{{ trans.providerApiHash }}</label>
              <input
                :id="`provider-rn-hash-${index}`" v-model="machine.hash" class="form-input" type="password"
                autocomplete="new-password" :placeholder="filledText(machine.filled)"
              >
            </div>
          </div>
          <div class="provider-machine-footer">
            <span class="text-sm" :class="resultClass(machine.result)">{{ resultText(machine.result) }}</span>
            <button type="button" class="btn btn-sm" @click="racknerd.machines.splice(index, 1)">{{ trans.providerRemove }}</button>
          </div>
        </div>
        <div class="provider-actions">
          <button type="button" class="btn" @click="racknerd.machines.push({ server_id: '', key: '', hash: '' })">+ {{ trans.providerAdd }}</button>
          <button type="button" class="btn btn-red" :disabled="busy || !status?.racknerd.machines.some(machine => machine.filled)" @click="clear('racknerd')">{{ trans.providerClear }}</button>
        </div>
      </div>

      <div class="provider-actions">
        <button type="submit" class="btn btn-primary btn-lg" :disabled="busy || !status?.ready">{{ trans.save }}</button>
        <button type="button" class="btn btn-lg" :disabled="busy || !status?.ready" @click="testNow">
          {{ testing ? trans.providerTesting : trans.providerTest }}
        </button>
        <span v-if="notice" class="text-sm" role="status" :class="notice.ok ? 'provider-ok' : 'provider-failed'">{{ notice.text }}</span>
      </div>
    </form>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { adminApi } from '../../../utils/api'

const POLL_INTERVAL_MS = 2000
const POLL_LIMIT = 60

const props = defineProps({
  trans: { type: Object, required: true },
  activeTab: { type: String, default: '' },
  servers: { type: Array, default: () => [] },
  selectedApiIndex: { type: Number, default: 0 }
})

const status = ref(null)
const raksmart = reactive({ username: '', password: '', machines: [] })
const racknerd = reactive({ machines: [] })
const working = ref(false)
const testing = ref(false)
const notice = ref(null)
const busy = computed(() => working.value || testing.value)
let disposed = false

const filledText = (filled) => (filled ? props.trans.providerFilled : props.trans.providerNotFilled)
const errorText = ({ code, detail }) => {
  const message = props.trans[`providerErr_${code}`] || props.trans.providerErr_internal
  return detail ? `${message} (${detail})` : message
}
const resultText = (result) => {
  if (!result) return props.trans.providerNever
  const time = new Date(result.at).toLocaleString()
  return result.ok ? `✅ ${props.trans.providerLastRead} · ${time}` : `❌ ${errorText(result)} · ${time}`
}
const resultClass = (result) => (!result ? 'text-muted' : result.ok ? 'provider-ok' : 'provider-failed')

// 输入框只在重新加载表单时重置；测试轮询只更新结果，不动正在填写的内容。
const applyStatus = (next, resetForm) => {
  status.value = next
  if (resetForm) {
    raksmart.username = ''
    raksmart.password = ''
    raksmart.machines = next.raksmart.machines.map(machine => ({ ...machine }))
    racknerd.machines = next.racknerd.machines.map(machine => ({ ...machine, key: '', hash: '' }))
    return
  }
  for (const [form, latest] of [[raksmart, next.raksmart], [racknerd, next.racknerd]]) {
    for (const machine of form.machines) {
      const match = latest.machines.find(item => item.server_id === machine.server_id)
      machine.result = match?.result || null
    }
  }
}

const call = async (payload, { resetForm = false } = {}) => {
  const result = await adminApi(payload, props.selectedApiIndex)
  if (result.error || !result.data?.status) throw new Error(props.trans[result.error] || props.trans.providerErr_internal)
  if (!disposed) applyStatus(result.data.status, resetForm)
  return result.data.status
}

const perform = async (operation, successText) => {
  if (busy.value) return
  working.value = true
  notice.value = null
  try {
    await operation()
    if (successText) notice.value = { ok: true, text: successText }
  } catch (e) {
    notice.value = { ok: false, text: e.message }
  } finally {
    working.value = false
  }
}

const load = () => perform(() => call({ action: 'provider_traffic_status' }, { resetForm: true }))

const save = () => perform(() => call({
  action: 'provider_traffic_save',
  raksmart: {
    username: raksmart.username,
    password: raksmart.password,
    machines: raksmart.machines.map(({ server_id, product_id }) => ({ server_id, product_id: String(product_id) }))
  },
  racknerd: { machines: racknerd.machines.map(({ server_id, key, hash }) => ({ server_id, key, hash })) }
}, { resetForm: true }), props.trans.providerSaved)

const clear = (provider) => {
  if (!window.confirm(props.trans.providerClearConfirm)) return
  perform(() => call({ action: 'provider_traffic_clear', provider }, { resetForm: true }), props.trans.providerCleared)
}

const testNow = async () => {
  if (busy.value) return
  testing.value = true
  notice.value = null
  try {
    await call({ action: 'provider_traffic_test' })
    for (let round = 0; round < POLL_LIMIT && !disposed; round += 1) {
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
      if (!(await call({ action: 'provider_traffic_status' })).running) break
    }
  } catch (e) {
    notice.value = { ok: false, text: e.message }
  } finally {
    testing.value = false
  }
}

watch(() => [props.activeTab, props.selectedApiIndex], ([tab, apiIndex], previous) => {
  if (tab !== 'provider') return
  if (!status.value || apiIndex !== previous?.[1]) load()
}, { immediate: true })

onBeforeUnmount(() => { disposed = true })
</script>

<style scoped>
.provider-machine {
  border: 1px solid var(--input-border);
  border-radius: 6px;
  padding: 12px 12px 10px;
  margin-bottom: 12px;
}

.provider-machine-footer,
.provider-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.provider-machine-footer {
  justify-content: space-between;
}

.provider-ok {
  color: var(--accent-green);
}

.provider-failed {
  color: var(--accent-red);
}
</style>
