<template>
  <div class="restocking">
    <div class="page-header">
      <h2>{{ t('restocking.title') }}</h2>
      <p>{{ t('restocking.description') }}</p>
    </div>

    <div v-if="initialLoading" class="loading">{{ t('common.loading') }}</div>
    <div v-else>
      <div class="card budget-card">
        <div class="budget-row">
          <label class="budget-label" for="restock-budget">{{ t('restocking.budget') }}</label>
          <div class="budget-value">{{ formatCurrency(budget, currentCurrency) }}</div>
        </div>
        <input
          id="restock-budget"
          class="budget-slider"
          type="range"
          min="0"
          :max="sliderMax"
          step="50"
          :value="budget"
          :disabled="submitting"
          :aria-valuetext="formatCurrency(budget, currentCurrency)"
          @input="onBudgetInput"
        />
        <div v-if="fullCost !== null" class="budget-helper">
          {{ t('restocking.fullCost', { amount: formatCurrencyWithDecimals(fullCost, currentCurrency, 2) }) }}
        </div>
      </div>

      <div v-if="loadError" class="error" role="alert">{{ t('restocking.loadError') }}</div>

      <div class="stats-grid">
        <div class="stat-card info">
          <div class="stat-label">{{ t('restocking.orderTotal') }}</div>
          <div class="stat-value">{{ formatCurrencyWithDecimals(orderTotal, currentCurrency, 2) }}</div>
        </div>
        <div class="stat-card success">
          <div class="stat-label">{{ t('restocking.remaining') }}</div>
          <div class="stat-value">{{ formatCurrencyWithDecimals(remainingBudget, currentCurrency, 2) }}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">{{ t('restocking.leadTime') }}</div>
          <div class="stat-value">{{ orderLeadTime > 0 ? t('restocking.days', { count: orderLeadTime }) : '-' }}</div>
        </div>
      </div>

      <div class="card" :aria-busy="isStale && !loadError">
        <div class="card-header">
          <h3 class="card-title">{{ t('restocking.recommendations') }} ({{ items.length }})</h3>
          <p class="ranking-note">{{ t('restocking.rankingNote') }}</p>
        </div>

        <!-- planBudget is null until a plan has loaded. Without this check, a failed first load
             would wrongly tell the user their budget is too low. -->
        <div v-if="items.length === 0" class="empty">
          {{ emptyMessage }}
        </div>
        <div v-else class="table-container">
          <table>
            <thead>
              <tr>
                <th>{{ t('restocking.table.sku') }}</th>
                <th>{{ t('restocking.table.itemName') }}</th>
                <th class="num">{{ t('restocking.table.growth') }}</th>
                <th class="num">{{ t('restocking.table.quantity') }}</th>
                <th class="num">{{ t('restocking.table.unitCost') }}</th>
                <th class="num">{{ t('restocking.table.lineTotal') }}</th>
                <th class="num">{{ t('restocking.table.leadTime') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in items" :key="item.sku">
                <td>{{ item.sku }}</td>
                <td>{{ translateProductName(item.name) }}</td>
                <td class="num">{{ formatGrowth(item.growth_percent) }}</td>
                <td class="num">
                  <strong>{{ item.recommended_quantity }}</strong>
                  <div v-if="item.recommended_quantity < item.needed_quantity" class="partial">
                    {{ t('restocking.partial', { count: item.recommended_quantity, needed: item.needed_quantity }) }}
                  </div>
                </td>
                <td class="num">{{ formatCurrencyWithDecimals(item.unit_cost, currentCurrency, 2) }}</td>
                <td class="num">{{ formatCurrencyWithDecimals(item.line_total, currentCurrency, 2) }}</td>
                <td class="num">{{ t('restocking.days', { count: item.lead_time_days }) }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="order-actions">
          <button
            type="button"
            class="place-order"
            :disabled="!canSubmit"
            @click="placeOrder"
          >
            {{ submitting ? t('restocking.placing') : t('restocking.placeOrder') }}
          </button>
          <div v-if="orderError" class="error inline-message" role="alert">{{ t('restocking.orderError') }}</div>
          <div v-if="successOrder" class="success-message" role="status">
            {{ t('restocking.success', { number: successOrder.order_number, date: formatDate(successOrder.expected_delivery) }) }}
            <router-link to="/orders">{{ t('restocking.viewOrders') }}</router-link>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { api } from '../api'
import { useI18n } from '../composables/useI18n'
import { formatCurrency, formatCurrencyWithDecimals } from '../utils/currency'

const DEFAULT_BUDGET = 2500
const DEBOUNCE_MS = 200
// Used until the first response tells us the real full restock cost
const FALLBACK_MAX = 5500

export default {
  name: 'Restocking',
  setup() {
    const { t, currentCurrency, currentLocale, translateProductName } = useI18n()

    // Budget follows the slider immediately (drives the label)
    const budget = ref(DEFAULT_BUDGET)
    // The plan currently displayed, and the budget it was computed for
    const items = ref([])
    const planBudget = ref(null)
    const orderTotal = ref(0)
    const remainingBudget = ref(DEFAULT_BUDGET)
    const fullCost = ref(null)

    const initialLoading = ref(true)
    const loadError = ref(false)
    const submitting = ref(false)
    const orderError = ref(false)
    const successOrder = ref(null)

    let debounceTimer = null
    // Incremented per request; only the latest request may update state
    let requestCounter = 0

    // Slider max: full cost rounded up to the next 500, set once from the first response.
    // The full cost falls as orders are placed, but the max must not follow it: the browser
    // would clamp the slider below the selected budget. For the same reason it never starts
    // below the default budget.
    const sliderMax = ref(FALLBACK_MAX)

    const emptyMessage = computed(() => {
      if (planBudget.value === null) return t('common.noData')
      // Nothing left to order is different from a budget that is too low
      return fullCost.value === 0 ? t('restocking.allCovered') : t('restocking.empty')
    })

    const orderLeadTime = computed(() =>
      items.value.reduce((max, item) => Math.max(max, item.lead_time_days || 0), 0)
    )

    // The displayed plan is stale if it was computed for a different budget (debounce or
    // request still pending), or the last refresh failed. Submitting a stale plan would
    // order something other than what the slider says, so the button is disabled.
    const isStale = computed(() => planBudget.value !== budget.value || loadError.value)

    const canSubmit = computed(() =>
      items.value.length > 0 && !submitting.value && !isStale.value
    )

    const loadRecommendations = async (requestedBudget) => {
      const requestId = ++requestCounter
      try {
        const data = await api.getRestockRecommendations(requestedBudget)
        // A newer request has been issued since: drop this out-of-date response
        if (requestId !== requestCounter) return
        items.value = data.items
        orderTotal.value = data.total_cost
        remainingBudget.value = data.remaining_budget
        planBudget.value = requestedBudget
        if (fullCost.value === null) {
          sliderMax.value = Math.max(DEFAULT_BUDGET, Math.ceil(data.full_restock_cost / 500) * 500)
        }
        fullCost.value = data.full_restock_cost
        loadError.value = false
      } catch (err) {
        if (requestId !== requestCounter) return
        // Keep the old plan on screen; loadError keeps submit disabled until a retry succeeds
        loadError.value = true
        console.error('Failed to load recommendations:', err)
      } finally {
        if (requestId === requestCounter) initialLoading.value = false
      }
    }

    const onBudgetInput = (event) => {
      budget.value = Number(event.target.value)
    }

    watch(budget, (value) => {
      // Any budget change invalidates previous order feedback
      successOrder.value = null
      orderError.value = false
      clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => loadRecommendations(value), DEBOUNCE_MS)
    })

    const placeOrder = async () => {
      // Re-check here too so a double click cannot submit twice
      if (!canSubmit.value) return
      submitting.value = true
      orderError.value = false
      successOrder.value = null
      // Snapshot exactly what is displayed
      const payload = items.value.map(item => ({ sku: item.sku, quantity: item.recommended_quantity }))
      try {
        successOrder.value = await api.createRestockOrder(planBudget.value, payload)
        // The plan on screen has now been ordered. Replace it before the button is enabled
        // again, so it can't be ordered twice. If this fails, loadError blocks submitting.
        await loadRecommendations(budget.value)
      } catch (err) {
        orderError.value = true
        console.error('Failed to place restock order:', err)
      } finally {
        submitting.value = false
      }
    }

    const formatGrowth = (value) => {
      const num = Number(value)
      if (!Number.isFinite(num)) return '-'
      return `${num > 0 ? '+' : ''}${num.toFixed(1)}%`
    }

    const formatDate = (dateString) => {
      const date = new Date(dateString)
      if (isNaN(date.getTime())) return '-'
      return date.toLocaleDateString(currentLocale.value === 'ja' ? 'ja-JP' : 'en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      })
    }

    onMounted(() => loadRecommendations(budget.value))
    onBeforeUnmount(() => clearTimeout(debounceTimer))

    return {
      t,
      currentCurrency,
      translateProductName,
      formatCurrency,
      formatCurrencyWithDecimals,
      budget,
      planBudget,
      items,
      orderTotal,
      remainingBudget,
      fullCost,
      sliderMax,
      emptyMessage,
      orderLeadTime,
      initialLoading,
      loadError,
      submitting,
      orderError,
      successOrder,
      isStale,
      canSubmit,
      onBudgetInput,
      placeOrder,
      formatGrowth,
      formatDate
    }
  }
}
</script>

<style scoped>
.budget-card {
  margin-bottom: 1.5rem;
}

.budget-row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  margin-bottom: 0.75rem;
}

.budget-label {
  color: #64748b;
  font-size: 0.875rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.budget-value {
  font-size: 2.25rem;
  font-weight: 700;
  color: #0f172a;
  letter-spacing: -0.025em;
}

.budget-slider {
  width: 100%;
  accent-color: #2563eb;
}

.budget-slider:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.budget-helper,
.ranking-note {
  color: #64748b;
  font-size: 0.875rem;
  margin-top: 0.5rem;
}

.ranking-note {
  margin: 0.25rem 0 0;
}

.num {
  text-align: right;
}

.partial {
  color: #ea580c;
  font-size: 0.75rem;
}

.empty {
  padding: 2rem;
  text-align: center;
  color: #64748b;
}

.order-actions {
  margin-top: 1.25rem;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.75rem;
}

.place-order {
  background: #0f172a;
  color: white;
  border: none;
  border-radius: 8px;
  padding: 0.625rem 1.25rem;
  font-size: 0.938rem;
  font-weight: 600;
  cursor: pointer;
}

.place-order:hover:not(:disabled) {
  background: #1e293b;
}

.place-order:disabled {
  background: #cbd5e1;
  cursor: not-allowed;
}

.inline-message {
  margin: 0;
}

.success-message {
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  color: #065f46;
  padding: 0.75rem 1rem;
  border-radius: 8px;
  font-size: 0.938rem;
}

.success-message a {
  margin-left: 0.5rem;
  color: #2563eb;
  font-weight: 600;
}
</style>
