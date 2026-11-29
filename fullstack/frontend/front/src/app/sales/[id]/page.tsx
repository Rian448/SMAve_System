'use client';
import { formatDate } from '@/lib/dateUtils';
import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import {
  api, JobOrder, JobOrderItem, RawMaterial, PaymentRecord, ManagedWorker, PaymentOverride,
  type ExcessPayment, type CustomerOrderSummary, type JobOrderPriority, PRIORITY_LABELS, type MaterialWasteLog,
  jobOrderItemCategory, jobOrderPriceBreakdown, jobOrderTotalFrom, vatBreakdown, MAX_JOB_ORDER_PRICE, isValidPriceInput, ACCEPTED_PAYMENT_METHODS, PAYMENT_METHOD_LABELS
} from '@/lib/api';
import { useAuth } from '@/context/AuthContext';
import { useVatRate } from '@/lib/useVatRate';
import { useFieldErrors, FieldError } from '@/lib/useFieldErrors';
import ExcessPayments from '@/components/ExcessPayments';
import ExtraMaterialDialog from '@/components/ExtraMaterialDialog';
import JobOrderDelivery from '@/components/JobOrderDelivery';
import { DELIVERY_ENABLED, WORKER_MANAGEMENT_PERMS } from '@/lib/permissions';
import { useConfirm } from '@/components/ConfirmDialog';
import { formatDuration } from '@/components/TaskFinishForm';
import { exactPeso } from '@/lib/format';
import SeatRowsEditor from '@/components/SeatRowsEditor';
import { loadSlipRows, toSavedSlipRows, type SlipRow } from '@/lib/slipRows';

type EditableJobOrderItem = JobOrderItem & {
  materialSource?: 'inventory' | 'custom';
  materialId?: number;
  category: 'material' | 'labor' | 'expense';
};

/** Workers' pay on this page (rates, labor cost and what each worker was paid). Hidden for
 *  now; set to true to show it again (the totals here then include labor too). Pay is still
 *  saved, and still counts in Costing and the Owner Dashboard. */
const SHOW_LABOR_PAY: boolean = false;

const PAY_UNIT: Record<string, { qty: string; rate: string }> = {
  per_hour: { qty: 'Hours', rate: 'Rate / hr' },
  per_day: { qty: 'Days', rate: 'Rate / day' },
  per_piece: { qty: 'Pieces', rate: 'Rate / pc' },
};

/** Small donut of how the job's cost splits between materials, labor and other expenses */
function CostDonut({ parts, formatCurrency }: {
  parts: { label: string; value: number; color: string }[];
  formatCurrency: (n: number) => string;
}) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  if (total <= 0) return null;
  const r = 40, c = 2 * Math.PI * r;
  const segments = parts.filter(p => p.value > 0).map((p, i, shown) => ({
    ...p,
    len: (p.value / total) * c,
    start: shown.slice(0, i).reduce((s, q) => s + (q.value / total) * c, 0),
  }));
  return (
    <div className="flex items-center gap-5">
      <svg viewBox="0 0 100 100" className="w-28 h-28 shrink-0 -rotate-90" role="img" aria-label="Cost breakdown">
        <circle cx="50" cy="50" r={r} fill="none" stroke="#f3f4f6" strokeWidth="16" />
        {segments.map(s => (
          <circle key={s.label} cx="50" cy="50" r={r} fill="none" stroke={s.color} strokeWidth="16"
            strokeDasharray={`${s.len} ${c - s.len}`} strokeDashoffset={-s.start} />
        ))}
      </svg>
      <ul className="space-y-1.5 text-sm">
        {parts.filter(p => p.value > 0).map(p => (
          <li key={p.label} className="flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: p.color }} />
            <span className="text-gray-600">{p.label}</span>
            <span className="font-semibold text-gray-900">{formatCurrency(p.value)}</span>
            <span className="text-xs text-gray-400">{((p.value / total) * 100).toFixed(0)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function JobOrderDetailPage() {
  const params = useParams();
  const router = useRouter();
  const { user, can } = useAuth();
  const [jobOrder, setJobOrder] = useState<JobOrder | null>(null);
  const [loading, setLoading] = useState(true);
  // Why the order couldn't be opened (another branch's order, connection lost...)
  const [loadError, setLoadError] = useState('');
  const [updating, setUpdating] = useState(false);
  const [inventoryMaterials, setInventoryMaterials] = useState<RawMaterial[]>([]);
  const [editingParts, setEditingParts] = useState<EditableJobOrderItem[]>([]);
  // Price is edited as: price for the work (VAT included) → discount % → total.
  // VAT is the share of the total shown alongside, never added on top.
  const [editedSubtotal, setEditedSubtotal] = useState('0');
  const [editedDiscount, setEditedDiscount] = useState('');
  const [vatOn, setVatOn] = useState(false);
  const vatRate = useVatRate();
  const [savingParts, setSavingParts] = useState(false);
  const [partsMsg, setPartsMsg] = useState('');
  // Why the last Save of parts/workers failed, shown by its Save button
  const [partsError, setPartsError] = useState('');
  const [error, setError] = useState('');

  // Extra materials: material issued beyond the plan (a recut after a mistake,
  // defective material, rework). Leaves stock and adds to the job's actual cost.
  const [showExtra, setShowExtra] = useState(false);
  const fe = useFieldErrors();
  const { confirm, confirmDialog } = useConfirm();
  const [extraMsg, setExtraMsg] = useState('');

  // Payment states
  const [paymentRecords, setPaymentRecords] = useState<PaymentRecord[]>([]);
  const [loadingPayments, setLoadingPayments] = useState(false);
  const [showPaymentForm, setShowPaymentForm] = useState(false);
  const [newPaymentAmount, setNewPaymentAmount] = useState('');
  const [newPaymentMethod, setNewPaymentMethod] = useState('cash');
  const [newPaymentRef, setNewPaymentRef] = useState('');
  const [newPaymentNotes, setNewPaymentNotes] = useState('');
  const [savingPayment, setSavingPayment] = useState(false);

  // Payment override request (supervisor -> needs admin approval)
  const [pendingOverride, setPendingOverride] = useState<PaymentOverride | null>(null);
  const [showOverrideForm, setShowOverrideForm] = useState(false);
  const [overrideStatus, setOverrideStatus] = useState('');
  const [overrideBalance, setOverrideBalance] = useState('');
  const [overrideReason, setOverrideReason] = useState('');
  const [submittingOverride, setSubmittingOverride] = useState(false);
  const [overrideMsg, setOverrideMsg] = useState('');

  const [showRevertConfirm, setShowRevertConfirm] = useState(false);
  // Summary shown before an order is marked complete
  const [showCompleteSummary, setShowCompleteSummary] = useState(false);
  // Money received on this order beyond its balance, and the customer's other
  // unpaid orders it can be applied to
  const [excessItems, setExcessItems] = useState<ExcessPayment[]>([]);
  const [customerUnpaid, setCustomerUnpaid] = useState<CustomerOrderSummary[]>([]);
  const [managedWorkers, setManagedWorkers] = useState<ManagedWorker[]>([]);

  // Workers on the job are Worker Management assignments; this page shows and edits
  // the same ones. Every staff role sees who is on the job and how far along it is;
  // only administrators, owners and supervisors see the pay and can change it.
  const canViewLabor = !!user;
  const seesLaborCost = !!user && ['administrator', 'owner', 'supervisor'].includes(user.role);

  useEffect(() => {
    api.managedWorkers.list().then(res => {
      setManagedWorkers((res.data?.workers || []).filter(w => w.isActive));
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (params.id) {
      api.sales.getJobOrder(parseInt(params.id as string))
        .then(response => {
          const order = response.data || null;
          setJobOrder(order);
          setLoading(false);
        })
        .catch(err => {
          setLoadError(err instanceof Error && err.message ? err.message : '');
          setLoading(false);
        });
    }
  }, [params.id]);

  useEffect(() => {
    if (!jobOrder) return;

    const blankItem: EditableJobOrderItem = {
      name: '', quantity: 1, unitPrice: 0, materialCost: 0, laborCost: 0,
      partType: 'other', materialName: '', materialSource: 'inventory',
      materialId: undefined, workerName: '', workerRate: 0, notes: '', category: 'material',
    };

    const items: EditableJobOrderItem[] = jobOrder.items && jobOrder.items.length > 0
      ? jobOrder.items.map((item): EditableJobOrderItem => {
          const category = jobOrderItemCategory(item);
          return {
            name: item.name || '',
            quantity: Number(item.quantity) || 0,
            unitPrice: Number(item.unitPrice) || 0,
            materialCost: Number(item.materialCost) || 0,
            laborCost: Number(item.laborCost) || 0,
            partType: item.partType || 'other',
            materialName: item.materialName || '',
            materialSource: 'inventory',
            // Keep the saved inventory link — dropping it made completion fall back to name matching
            materialId: item.materialId ? Number(item.materialId) : undefined,
            workerName: item.workerName || '',
            workerRate: Number(item.workerRate) || 0,
            workerId: item.workerId,
            notes: item.notes || '',
            category,
            assignmentId: item.assignmentId,
            slipRole: item.slipRole,
            actualLaborCost: item.actualLaborCost,
            assignmentStatus: item.assignmentStatus,
            scheduledDate: item.scheduledDate,
            hoursWorked: item.hoursWorked,
          };
        })
      : [blankItem];

    setEditingParts(items);
    // Edited as a VAT-inclusive price, so saving keeps the total (older orders too)
    const price = jobOrderPriceBreakdown(jobOrder.totalPrice || 0, jobOrder.discountPercent, jobOrder.vatPercent, true);
    setEditedSubtotal(String(price.subtotal));
    setEditedDiscount(price.discountPercent ? String(price.discountPercent) : '');
    setVatOn(price.vatPercent > 0);
  }, [jobOrder]);

  // Slip editing state
  const [slipRows, setSlipRows] = useState<SlipRow[]>(() => loadSlipRows([]));
  const [slipCenter, setSlipCenter] = useState('');
  const [slipSides, setSlipSides] = useState('');
  const [slipBack, setSlipBack] = useState('');
  const [slipDStitch, setSlipDStitch] = useState('');
  const [slipPiping, setSlipPiping] = useState('');
  const [slipPockets, setSlipPockets] = useState('');
  const [slipLogo, setSlipLogo] = useState('');
  const [slipSpec, setSlipSpec] = useState('');
  const [savingSlip, setSavingSlip] = useState(false);
  const [slipMessage, setSlipMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const sd = jobOrder?.slipData;
    if (!sd) return;
    // Every saved row: keeping only four here, then saving, would delete the others
    if (sd.rows) setSlipRows(loadSlipRows(sd.rows));
    setSlipCenter(sd.materialCenter || '');
    setSlipSides(sd.materialSides || '');
    setSlipBack(sd.materialBack || '');
    setSlipDStitch(sd.dStitch || '');
    setSlipPiping(sd.piping || '');
    setSlipPockets(sd.pockets || '');
    setSlipLogo(sd.logo || '');
    setSlipSpec(sd.specification || '');
  }, [jobOrder?.slipData]);

  /** The slip's Cutter / Sewer: the workers on the order's Cutting / Sewing labor lines
      (the line picked on the slip, a line named for the task, or a worker of that type) */
  const slipWorkerNames = (role: 'cutter' | 'sewer') => {
    const task = role === 'cutter' ? 'cutting' : 'sewing';
    const names = (jobOrder?.items || [])
      .filter(it => (it.category === 'labor' || (!it.category && it.workerId)) && it.workerId)
      .filter(it => {
        if (it.slipRole) return it.slipRole === role;
        if ((it.name || '').trim().toLowerCase() === task) return true;
        const w = managedWorkers.find(m => m.id === it.workerId);
        return (w?.workType || '').toLowerCase() === role;
      })
      .map(it => it.workerName || managedWorkers.find(m => m.id === it.workerId)?.name || '')
      .filter(Boolean);
    return Array.from(new Set(names)).join(', ');
  };

  const saveSlip = async () => {
    if (!jobOrder) return;
    setSavingSlip(true);
    setSlipMessage(null);
    try {
      await api.sales.updateJobOrder(jobOrder.id, {
        slipData: {
          // Keeps the cutter / sewer as they are: those are changed in Workers & Labor
          ...jobOrder.slipData,
          rows: toSavedSlipRows(slipRows),
          materialCenter: slipCenter,
          materialSides: slipSides,
          materialBack: slipBack,
          dStitch: slipDStitch,
          piping: slipPiping,
          pockets: slipPockets,
          logo: slipLogo,
          specification: slipSpec,
        }
      });
      setSlipMessage({ ok: true, text: 'Slip saved.' });
      await reloadJobOrder();
    } catch (err) {
      setSlipMessage({ ok: false, text: err instanceof Error && err.message ? err.message : 'Could not save the slip.' });
    } finally {
      setSavingSlip(false);
    }
  };

  // Production changes (parts, status, workers) stay with staff who may edit orders
  // before a down payment (sales.edit_unpaid, by default administrators and
  // supervisors); the server refuses edits to unpaid confirmed orders without it.
  const canEditParts = can('sales.edit') && can('sales.edit_unpaid');
  const canEditLabor = canEditParts && seesLaborCost;
  const canUpdatePaymentStatus = can('payments.add');
  // Those who can't approve overrides themselves send a request for approval instead
  const canRequestOverride = can('payments.request_override') && !can('payments.approve_override');
  const canCreateNewMaterial = can('inventory.add');
  const canIssueExtra = can('inventory.log_waste');

  const reloadJobOrder = async () => {
    if (!jobOrder) return;
    const res = await api.sales.getJobOrder(jobOrder.id);
    if (res.data) setJobOrder(res.data);
  };

  const openExtra = () => {
    setExtraMsg('');
    setShowExtra(true);
  };

  /** Undo an entry made by mistake: the quantity goes back into stock */
  const undoExtra = async (x: MaterialWasteLog) => {
    if (!jobOrder) return;
    const ok = await confirm({
      title: 'Undo this extra material?',
      message: <>{x.quantity} of <span className="font-medium text-gray-900">{x.materialName}</span> goes back into
        stock and comes off this job&apos;s cost.</>,
      confirmLabel: 'Undo',
      variant: 'warning',
    });
    if (!ok) return;
    try {
      await api.sales.undoExtraMaterial(jobOrder.id, x.id);
      setExtraMsg('Undone. The material was returned to stock.');
      await reloadJobOrder();
    } catch (err) {
      setExtraMsg(err instanceof Error && err.message ? `Not undone: ${err.message}` : 'Not undone. Please try again.');
    }
  };
  // Extra material can be issued once work has started: the order is in progress or
  // completed, or a worker has started their task while the order still says pending
  const workStarted = !!jobOrder && (jobOrder.status === 'in_progress' || jobOrder.status === 'completed'
    || (jobOrder.status === 'pending' && (jobOrder.items || []).some(it => it.assignmentStatus === 'in_progress')));

  useEffect(() => {
    const isFinished = jobOrder?.status === 'completed' || jobOrder?.status === 'delivered';
    if (!jobOrder || (!canEditParts && !isFinished)) return;

    const loadMaterials = async () => {
      try {
        const response = await api.inventory.getRawMaterials(
          jobOrder.branchId ? { branchId: jobOrder.branchId, includeWarehouse: true } : undefined
        );
        setInventoryMaterials(response.data || []);
      } catch (err) {
        console.error('Failed to load raw materials for job order editing:', err);
      }
    };

    loadMaterials();
  }, [jobOrder, canEditParts]);

  const updateStatus = async (newStatus: string) => {
    if (!jobOrder) return;
    setUpdating(true);
    setError('');
    try {
      await api.sales.updateJobOrder(jobOrder.id, { status: newStatus as JobOrder['status'] });
      setJobOrder({ ...jobOrder, status: newStatus as JobOrder['status'] });
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not change the status.');
    }
    setUpdating(false);
  };

  /** Priority sets the order Worker Management lists the job in */
  const updatePriority = async (priority: JobOrderPriority) => {
    if (!jobOrder) return;
    const previous = jobOrder.priority;
    setJobOrder({ ...jobOrder, priority });
    try {
      await api.sales.updateJobOrder(jobOrder.id, { priority });
    } catch (err) {
      setJobOrder({ ...jobOrder, priority: previous });
      setError(err instanceof Error && err.message ? err.message : 'Could not change the priority.');
    }
  };

  const addMaterialPart = () => {
    setEditingParts((prev) => [...prev, {
      name: '',
      quantity: 1,
      unitPrice: 0,
      materialCost: 0,
      laborCost: 0,
      partType: 'other',
      materialName: '',
      materialSource: 'inventory',
      materialId: undefined,
      workerName: '',
      workerRate: 0,
      notes: '',
      category: 'material',
    }]);
  };

  const addLaborPart = () => {
    setEditingParts((prev) => [...prev, {
      name: '',
      quantity: 1,
      unitPrice: 0,
      materialCost: 0,
      laborCost: 0,
      partType: 'other',
      materialName: '',
      materialSource: 'inventory',
      materialId: undefined,
      workerName: '',
      workerRate: 0,
      notes: '',
      category: 'labor',
    }]);
  };

  const addExpensePart = () => {
    setEditingParts((prev) => [...prev, {
      name: '',
      quantity: 1,
      unitPrice: 0,
      materialCost: 0,
      laborCost: 0,
      partType: 'other',
      notes: '',
      category: 'expense',
    }]);
  };

  const updateOrderPart = (index: number, field: keyof EditableJobOrderItem, value: string | number) => {
    setEditingParts((prev) => prev.map((item, itemIndex) => (itemIndex === index ? { ...item, [field]: value } : item)));
  };

  const updateOrderPartMaterialSource = (index: number, value: string) => {
    setEditingParts((prev) => prev.map((item, itemIndex) => {
      if (itemIndex !== index) return item;
      if (value === 'custom') {
        return { ...item, materialSource: 'custom', materialId: undefined, name: item.name || '' };
      }
      const selectedId = Number(value);
      const selectedMaterial = inventoryMaterials.find((material) => material.id === selectedId);
      if (!selectedMaterial) {
        return { ...item, materialSource: 'inventory', materialId: undefined, materialCost: 0, unitPrice: 0, name: item.materialSource === 'custom' ? '' : item.name };
      }
      return {
        ...item,
        materialSource: 'inventory',
        materialId: selectedMaterial.id,
        name: selectedMaterial.materialType,
        materialCost: Number(selectedMaterial.unitPrice) || 0,
        unitPrice: Number(selectedMaterial.unitPrice) || 0
      };
    }));
  };

  const removeOrderPart = (index: number) => {
    setEditingParts((prev) => prev.filter((_, itemIndex) => itemIndex !== index));
  };

  const saveOrderParts = async () => {
    if (!jobOrder || savingParts) return;
    // Set before any awaits so a double-click can't create new materials twice
    setSavingParts(true);
    setPartsError('');

    const normalizedItems: JobOrderItem[] = [];

    for (const item of editingParts) {
      // A labor line with a worker but no task name is still real work — name it
      // after the worker's trade instead of dropping it (which also unassigned them)
      const lineWorker = item.category === 'labor' ? managedWorkers.find(w => w.id === item.workerId) : undefined;
      const materialName = item.name.trim()
        || (lineWorker ? lineWorker.workType.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : '')
        || (item.category === 'labor' && item.workerId ? 'Labor' : '');
      if (!materialName) continue;

      // Resolve the inventory material ID for this line item
      let resolvedMaterialId: number | undefined =
        item.category === 'material' && item.materialId ? Number(item.materialId) : undefined;

      if (item.category === 'material' && item.materialSource === 'custom') {
        if (!canCreateNewMaterial) {
          setSavingParts(false);
          setPartsError('Only administrators and supervisors can add new materials to inventory.');
          return;
        }

        const normalizedMaterialName = materialName.toLowerCase();
        const existingMaterial = inventoryMaterials.find(
          (material) => material.materialType.trim().toLowerCase() === normalizedMaterialName
        );

        if (existingMaterial) {
          resolvedMaterialId = existingMaterial.id;
        } else {
          let createdMaterialResponse;
          try {
            createdMaterialResponse = await api.inventory.createRawMaterial({
              materialType: materialName,
              color: '',
              pattern: '',
              unitPrice: Number(item.materialCost) || Number(item.unitPrice) || 0,
              stockQuantity: 0,
              branchId: jobOrder.branchId,
              status: 'needed',
              sourceJobOrderId: jobOrder.jobOrderId
            });
          } catch (err) {
            setSavingParts(false);
            setPartsError(err instanceof Error && err.message ? err.message : `Couldn't add "${materialName}" to inventory.`);
            return;
          }

          if (createdMaterialResponse.data) {
            const newMaterial = createdMaterialResponse.data;
            resolvedMaterialId = newMaterial.id;
            setInventoryMaterials((prev) =>
              prev.some((material) => material.id === newMaterial.id)
                ? prev
                : [...prev, newMaterial]
            );
          }
        }
      }

      const isLabor = item.category === 'labor';
      normalizedItems.push({
        name: materialName,
        category: item.category,
        quantity: Number(item.quantity) || 0,
        unitPrice: Number(item.unitPrice) || ((Number(item.materialCost) || 0) + (Number(item.laborCost) || 0)),
        materialCost: isLabor ? 0 : Number(item.materialCost) || 0,
        laborCost: isLabor ? Number(item.laborCost) || 0 : 0,
        partType: item.partType || 'other',
        materialName: item.materialName?.trim() || '',
        workerName: isLabor ? item.workerName?.trim() || '' : '',
        workerRate: Number(item.workerRate) || 0,
        workerId: isLabor ? item.workerId || undefined : undefined,
        notes: item.notes?.trim() || '',
        // The server owns the worker assignment link and the actual pay
        ...(isLabor && item.assignmentId ? { assignmentId: item.assignmentId } : {}),
        // Kept so the line stays the slip's Cutter / Sewer line
        ...(isLabor && item.slipRole ? { slipRole: item.slipRole } : {}),
        ...(resolvedMaterialId ? { materialId: resolvedMaterialId } : {})
      });
    }

    const discountPercent = Math.min(Math.max(Number(editedDiscount) || 0, 0), 100);
    let subtotal = Number(editedSubtotal) || 0;
    // An order that was never priced falls back to what the parts cost, as before
    if (!subtotal && !(jobOrder.totalPrice > 0)) {
      subtotal = normalizedItems.reduce(
        (sum, item) => sum + item.quantity * ((Number(item.materialCost) || 0) + (Number(item.laborCost) || 0)), 0);
    }
    if (subtotal > MAX_JOB_ORDER_PRICE) {
      setSavingParts(false);
      setPartsError('Price for the work must be less than ₱100,000,000 (up to 8 digits).');
      return;
    }
    const totalPrice = jobOrderTotalFrom(subtotal, discountPercent);

    setSavingParts(true);
    setPartsMsg('');
    setPartsError('');
    try {
      const response = await api.sales.updateJobOrder(jobOrder.id, {
        items: normalizedItems,
        // The server works out the total and VAT from these
        priceForWork: subtotal,
        discountPercent: discountPercent || null,
        vatIncluded: vatOn,
      });

      const updated = response.data;
      if (updated) {
        setJobOrder({
          ...jobOrder,
          // Use the server's copy: it carries each labor line's worker assignment
          items: updated.items ?? normalizedItems,
          // Deleting the slip's Cutting / Sewing line clears that name on the slip
          ...(updated.slipData && (updated.slipData.cutterName !== jobOrder.slipData?.cutterName
            || updated.slipData.sewerName !== jobOrder.slipData?.sewerName) ? { slipData: updated.slipData } : {}),
          totalPrice: updated.totalPrice ?? totalPrice,
          discountPercent: updated.discountPercent ?? (discountPercent || null),
          vatPercent: updated.vatPercent ?? null,
          vatInclusive: updated.vatInclusive ?? true,
          vatAmount: updated.vatAmount,
          actualCost: updated.actualCost ?? jobOrder.actualCost,
          balance: updated.balance ?? Math.max(totalPrice - (jobOrder.downPayment || 0), 0),
          paymentStatus: updated.paymentStatus || jobOrder.paymentStatus
        });
        setPartsMsg('Saved.');
        setTimeout(() => setPartsMsg(''), 4000);
      }
    } catch (err) {
      console.error(err);
      setPartsError(err instanceof Error && err.message ? err.message : 'Could not save. Please try again.');
    } finally {
      setSavingParts(false);
    }
  };

  useEffect(() => {
    if (!jobOrder?.id) return;
    setLoadingPayments(true);
    api.payments.getAll({ jobOrderId: jobOrder.id })
      .then(res => setPaymentRecords(res.data || []))
      .catch(err => console.error(err))
      .finally(() => setLoadingPayments(false));
    api.paymentOverrides.list({ jobOrderId: jobOrder.id, status: 'pending' })
      .then(res => setPendingOverride(res.data?.[0] || null))
      .catch(() => setPendingOverride(null));
    loadExcess(jobOrder.id, jobOrder.customerId);
  }, [jobOrder?.id]);

  const loadExcess = (orderId: number, customerId?: number) => {
    api.excessPayments.list({ jobOrderId: orderId })
      .then(res => setExcessItems((res.data || []).filter(e => e.jobOrderId === orderId)))
      .catch(() => setExcessItems([]));
    if (customerId) {
      api.customers.get(customerId)
        .then(res => setCustomerUnpaid(res.data?.unpaidOrders || []))
        .catch(() => setCustomerUnpaid([]));
    }
  };

  const submitOverride = async () => {
    if (!jobOrder) return;
    if (!overrideStatus && overrideBalance === '') {
      setOverrideMsg('Choose a new payment status or a new balance to override.');
      return;
    }
    setSubmittingOverride(true); setOverrideMsg('');
    try {
      await api.paymentOverrides.create({
        jobOrderId: jobOrder.id,
        paymentStatus: overrideStatus || undefined,
        balance: overrideBalance !== '' ? parseFloat(overrideBalance) : undefined,
        reason: overrideReason || undefined,
      });
      setShowOverrideForm(false);
      setOverrideStatus(''); setOverrideBalance(''); setOverrideReason('');
      const res = await api.paymentOverrides.list({ jobOrderId: jobOrder.id, status: 'pending' });
      setPendingOverride(res.data?.[0] || null);
    } catch (err) {
      setOverrideMsg(err instanceof Error ? err.message : 'Failed to submit override request.');
    } finally { setSubmittingOverride(false); }
  };

  const recordPayment = async () => {
    if (!jobOrder) return;
    const amount = parseFloat(newPaymentAmount);
    if (!amount || amount <= 0) return;
    const balanceLeft = Math.max(0, (jobOrder.totalPrice || 0) - paymentRecords.reduce((s, r) => s + r.amount, 0));
    const over = amount - balanceLeft;
    // Cash over the balance is change handed back now; online money over it is kept as excess
    if (fe.show({
      'payment-amount': over > 0.005 && newPaymentMethod === 'cash'
        && `That is more than the ${formatCurrency(balanceLeft)} balance. Record ${formatCurrency(balanceLeft)} and give ${formatCurrency(over)} change.`,
    })) return;
    setSavingPayment(true);
    try {
      await api.payments.create({
        jobOrderId: jobOrder.id,
        amount,
        paymentMethod: newPaymentMethod,
        referenceNumber: newPaymentRef || undefined,
        notes: newPaymentNotes || undefined,
        recordExcess: over > 0.005,
      });
      loadExcess(jobOrder.id, jobOrder.customerId);
      const res = await api.payments.getAll({ jobOrderId: jobOrder.id });
      const records = res.data || [];
      setPaymentRecords(records);
      const newTotalPaid = records.reduce((s: number, r: PaymentRecord) => s + r.amount, 0);
      const newBalance = Math.max(0, (jobOrder.totalPrice || 0) - newTotalPaid);
      const newStatus: 'paid' | 'partial' | 'unpaid' =
        newBalance <= 0 ? 'paid' : newTotalPaid > 0 ? 'partial' : 'unpaid';
      setJobOrder({ ...jobOrder, downPayment: newTotalPaid, balance: newBalance, paymentStatus: newStatus });
      setNewPaymentAmount('');
      setNewPaymentRef('');
      setNewPaymentNotes('');
      setShowPaymentForm(false);
    } catch (err) {
      console.error(err);
      // e.g. more than the remaining balance
      setError(err instanceof Error && err.message ? err.message : 'Failed to record payment.');
    } finally {
      setSavingPayment(false);
    }
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'pending': return 'bg-yellow-100 text-yellow-700';
      case 'in_progress': return 'bg-blue-100 text-blue-700';
      case 'ready_for_installation': return 'bg-orange-100 text-orange-700';
      case 'completed': return 'bg-green-100 text-green-700';
      case 'delivered': return 'bg-purple-100 text-purple-700';
      case 'cancelled': return 'bg-red-100 text-red-700';
      default: return 'bg-gray-100 text-gray-700';
    }
  };

  const formatCurrency = (amount: number) => exactPeso(amount || 0);

  /** Prints on half-letter paper (5.5 x 8.5 in). The size is set only for this print,
   *  so other pages that print (reports, costing) keep the A4 default. */
  const printInvoice = () => {
    const pageSize = document.createElement('style');
    pageSize.textContent = '@page { size: 5.5in 8.5in; margin: 8mm 9mm; }';
    document.head.appendChild(pageSize);
    document.documentElement.classList.add('printing-invoice');
    const cleanUp = () => {
      pageSize.remove();
      document.documentElement.classList.remove('printing-invoice');
    };
    window.addEventListener('afterprint', cleanUp, { once: true });
    window.print();
    // Browsers that don't fire afterprint still return here once the dialog closes
    setTimeout(cleanUp, 1000);
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50">
        <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
          <div className="flex items-center justify-center h-64">
            <div className="animate-spin w-8 h-8 border-4 border-[#011c72] border-t-transparent rounded-full"></div>
          </div>
        </main>
      </div>
    );
  }

  if (!jobOrder) {
    return (
      <div className="min-h-screen bg-gray-50">
        <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
          <div className="bg-red-50 border border-red-200 rounded-xl p-6 text-center">
            <p className="text-red-600">{loadError || 'Job order not found'}</p>
            <button onClick={() => router.push('/sales')} className="mt-4 text-[#011c72] hover:text-[#011c72] font-medium">
              Back to Sales
            </button>
          </div>
        </main>
      </div>
    );
  }

  const itemBreakdown = (jobOrder.items || []).map((item) => {
    const category = jobOrderItemCategory(item);
    const quantity = Number(item.quantity) || 0;
    const unitPrice = Number(item.unitPrice) || 0;
    const materialCostPerUnit = Number(item.materialCost) || 0;
    const laborCostPerUnit = Number(item.laborCost) || 0;
    const estimatedLabor = quantity * laborCostPerUnit;
    const hasActual = category === 'labor' && item.actualLaborCost != null;
    return {
      ...item,
      category,
      quantity,
      unitPrice,
      materialCostPerUnit,
      laborCostPerUnit,
      linePrice: quantity * unitPrice,
      lineMaterialCost: category === 'material' ? quantity * materialCostPerUnit : 0,
      lineExpenseCost: category === 'expense' ? quantity * materialCostPerUnit : 0,
      estimatedLaborCost: estimatedLabor,
      // Once the worker has finished, what they were actually paid replaces the estimate
      lineLaborCost: hasActual ? Number(item.actualLaborCost) : estimatedLabor,
      hasActualLabor: hasActual,
    };
  });

  const materialSubtotal = itemBreakdown.reduce((total, item) => total + item.lineMaterialCost, 0);
  const laborSubtotal = itemBreakdown.reduce((total, item) => total + item.lineLaborCost, 0);
  const expenseSubtotal = itemBreakdown.reduce((total, item) => total + item.lineExpenseCost, 0);
  const laborLines = itemBreakdown.filter(i => i.category === 'labor');
  const unfinishedWorkers = laborLines.filter(i => i.assignmentId && i.assignmentStatus !== 'completed').length;
  const laborEstimateTotal = laborLines.reduce((t, i) => t + i.estimatedLaborCost, 0);
  const anyActualLabor = laborLines.some(i => i.hasActualLabor);
  const costItems = SHOW_LABOR_PAY ? itemBreakdown : itemBreakdown.filter(i => i.category !== 'labor');

  const partsTotal = (category: EditableJobOrderItem['category'], field: 'materialCost' | 'laborCost') =>
    editingParts
      .filter(p => p.category === category)
      .reduce((sum, p) => sum + ((Number(p.quantity) || 0) * (Number(p[field]) || 0)), 0);
  const materialPartsTotal = partsTotal('material', 'materialCost');
  const laborPartsTotal = partsTotal('labor', 'laborCost');
  const expensePartsTotal = partsTotal('expense', 'materialCost');
  const laborPartsCost = editingParts
    .filter(p => p.category === 'labor')
    .reduce((sum, p) => sum + (p.actualLaborCost != null
      ? Number(p.actualLaborCost)
      : (Number(p.quantity) || 0) * (Number(p.laborCost) || 0)), 0);
  const computedPartsTotal = materialPartsTotal + laborPartsCost + expensePartsTotal;

  // Price being edited in the parts editor
  const editDiscountPct = Math.min(Math.max(Number(editedDiscount) || 0, 0), 100);
  // An order keeps the VAT rate it was priced at; switching VAT on uses the rate in Settings
  const editVatPct = vatOn ? (Number(jobOrder.vatPercent) || vatRate) : 0;
  const editTotal = jobOrderTotalFrom(Number(editedSubtotal) || 0, editDiscountPct);
  const editPrice = jobOrderPriceBreakdown(editTotal, editDiscountPct, editVatPct, true);

  // Saved price, split into its parts (older orders had VAT added on top)
  const price = jobOrderPriceBreakdown(jobOrder.totalPrice || 0, jobOrder.discountPercent, jobOrder.vatPercent,
                                       !!jobOrder.vatInclusive);
  const showPriceBreakdown = price.discount > 0 || price.vat > 0;

  // Financial summary (shown when completed/delivered). VAT is collected for the
  // government, so profit is measured on the price before VAT.
  // With workers' pay hidden, labor is left out so the lines shown add up (the profit is
  // then labelled "before labor"); Costing and the Owner Dashboard still count it
  const actualExpenses = materialSubtotal + (SHOW_LABOR_PAY ? laborSubtotal : 0) + expenseSubtotal;
  const finalPrice = jobOrder.totalPrice || 0;
  const revenue = price.net;
  const grossProfit = revenue - actualExpenses;
  const profitMarginPct = revenue > 0 ? (grossProfit / revenue) * 100 : 0;
  const isProfit = grossProfit >= 0;
  const estimatedCostQuoted = jobOrder.estimatedCost || 0;
  const priceDiff = finalPrice - estimatedCostQuoted;
  const priceDiffPct = estimatedCostQuoted > 0 ? (priceDiff / estimatedCostQuoted) * 100 : 0;

  const costParts = [
    { label: 'Materials', value: materialSubtotal, color: '#3b82f6' },
    ...(SHOW_LABOR_PAY ? [{ label: 'Labor', value: laborSubtotal, color: '#011c72' }] : []),
    { label: 'Other expenses', value: expenseSubtotal, color: '#f59e0b' },
  ];

  // Payment calculation — fall back to job order's stored downPayment for legacy orders with no records
  const totalPaid = paymentRecords.length > 0
    ? paymentRecords.reduce((sum, r) => sum + (r.amount || 0), 0)
    : (jobOrder.downPayment || 0);
  const remainingBalance = Math.max(0, (jobOrder.totalPrice || 0) - totalPaid);
  const isFullySettled = remainingBalance <= 0;

  const inputClass = "w-full px-3 py-2 rounded-lg border border-gray-200 bg-white text-sm text-gray-900 focus:ring-2 focus:ring-[#011c72] focus:border-transparent";

  return (
    <div className="job-order-print min-h-screen bg-gray-50">
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">

        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-8">
          <div>
            <button
              onClick={() => router.push('/sales')}
              className="flex items-center text-gray-500 hover:text-[#011c72] mb-3 text-sm transition-colors"
            >
              <svg className="w-4 h-4 mr-1" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
              Back to Sales
            </button>
            <h1 className="text-2xl font-bold text-gray-900">
              Job Order <span className="text-[#011c72]">#{jobOrder.jobOrderId}</span>
            </h1>
            <p className="text-sm text-gray-500 mt-1">
              Created {formatDate(jobOrder.createdAt)}
            </p>
          </div>
          <div className="no-print flex flex-wrap items-center gap-3">
            <span className={`px-3 py-1.5 text-sm font-semibold rounded-full whitespace-nowrap ${getStatusColor(jobOrder.status)}`}>
              {jobOrder.status.replace(/_/g, ' ').toUpperCase()}
            </span>
            {canEditParts && !['cancelled', 'voided', 'completed', 'delivered'].includes(jobOrder.status) ? (
              <label className="inline-flex items-center gap-1.5 text-sm text-gray-600">
                Priority
                <select value={jobOrder.priority || 'normal'} onChange={(e) => updatePriority(e.target.value as JobOrderPriority)}
                  className="px-2 py-1 rounded-lg border border-gray-200 bg-white text-sm text-gray-900 focus:ring-2 focus:ring-[#011c72]">
                  {(['urgent', 'high', 'normal', 'low'] as const).map((p) => (
                    <option key={p} value={p}>{PRIORITY_LABELS[p]}</option>
                  ))}
                </select>
              </label>
            ) : jobOrder.priority && jobOrder.priority !== 'normal' && (
              <span className={`px-3 py-1.5 text-sm font-semibold rounded-full ${jobOrder.priority === 'urgent' ? 'bg-red-100 text-red-700' : jobOrder.priority === 'high' ? 'bg-orange-100 text-orange-700' : 'bg-gray-100 text-gray-500'}`}>
                {PRIORITY_LABELS[jobOrder.priority].toUpperCase()} PRIORITY
              </span>
            )}
            {canEditParts && jobOrder.status === 'in_progress' && (
              <button
                onClick={() => updateStatus('pending')}
                disabled={updating}
                className="px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 border border-gray-300 rounded-lg font-medium transition-colors disabled:opacity-50 text-sm flex items-center gap-1.5"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                </svg>
                Back to Pending
              </button>
            )}
            {canEditParts && jobOrder.status === 'completed' && (
              <button
                onClick={() => setShowRevertConfirm(true)}
                disabled={updating}
                className="px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 border border-gray-300 rounded-lg font-medium transition-colors disabled:opacity-50 text-sm flex items-center gap-1.5"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                </svg>
                Back to In Progress
              </button>
            )}
            {canEditParts && jobOrder.status === 'pending' && (
              <button onClick={() => updateStatus('in_progress')} disabled={updating} className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-medium transition-colors disabled:opacity-50 text-sm">
                Start Work
              </button>
            )}
            {canEditParts && jobOrder.status === 'in_progress' && (
              <button
                onClick={() => setShowCompleteSummary(true)}
                disabled={updating || !isFullySettled}
                title={!isFullySettled ? 'Payment must be fully settled before marking as complete' : ''}
                className="px-4 py-2 bg-green-600 hover:bg-green-700 text-white rounded-lg font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-sm"
              >
                Mark Complete
              </button>
            )}
          </div>
        </div>

        {jobOrder.status === 'in_progress' && unfinishedWorkers > 0 && (
          <div className="no-print mb-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            {unfinishedWorkers} assigned worker task{unfinishedWorkers > 1 ? 's are' : ' is'} not finished yet in Worker Management.
            Their actual pay is added to this order&apos;s labor cost when they finish.
          </div>
        )}

        {error && (
          <div className="mb-6 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 flex items-start gap-2">
            <svg className="w-5 h-5 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            {error}
          </div>
        )}

        {/* Revert-to-in_progress confirmation modal */}
        {showRevertConfirm && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm px-4">
            <div className="bg-white rounded-2xl shadow-xl border border-gray-200 w-full max-w-md p-6">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-full bg-yellow-100 flex items-center justify-center shrink-0">
                  <svg className="w-5 h-5 text-yellow-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                  </svg>
                </div>
                <div>
                  <h3 className="text-base font-bold text-gray-900">Revert to In Progress?</h3>
                  <p className="text-sm text-gray-500">This order is currently marked as completed.</p>
                </div>
              </div>
              <p className="text-sm text-gray-600 mb-6">
                Are you sure you want to move this job order back to <span className="font-semibold text-blue-600">In Progress</span>? This will undo the completed status.
              </p>
              <div className="flex gap-3 justify-end">
                <button
                  onClick={() => setShowRevertConfirm(false)}
                  className="px-4 py-2 rounded-lg border border-gray-200 text-gray-700 text-sm font-medium hover:bg-gray-100 transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={async () => { setShowRevertConfirm(false); await updateStatus('in_progress'); }}
                  disabled={updating}
                  className="px-4 py-2 rounded-lg bg-yellow-600 hover:bg-yellow-700 text-white text-sm font-medium transition-colors disabled:opacity-50"
                >
                  Yes, Revert to In Progress
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Mark-complete confirmation: a summary of the whole order to check first */}
        {showCompleteSummary && (() => {
          const vehicle = jobOrder.vehicleInfo;
          const car = vehicle ? [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ') : '';
          const workLines = laborLines;
          const installLines = workLines.filter(l => /install/i.test(`${l.name} ${l.notes || ''}`));
          const materialItems = itemBreakdown.filter(i => i.category === 'material' && (i.name || i.materialName));
          const expenseItems = itemBreakdown.filter(i => i.category === 'expense' && i.name);
          const extras = jobOrder.extraMaterials || [];
          const payments = [...paymentRecords].sort(
            (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
          const statusChip = (s?: string) => {
            const label = s === 'completed' ? 'Done' : s === 'submitted' ? 'Waiting for approval' : s === 'in_progress' ? 'In progress' : s === 'pending' ? 'Not started' : 'Not assigned';
            const color = s === 'completed' ? 'bg-green-100 text-green-700'
              : s === 'submitted' ? 'bg-amber-100 text-amber-800'
              : s === 'in_progress' ? 'bg-blue-100 text-blue-700'
              : s === 'pending' ? 'bg-amber-100 text-amber-700' : 'bg-gray-100 text-gray-500';
            return <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold whitespace-nowrap ${color}`}>{label}</span>;
          };
          const section = (title: string, children: React.ReactNode) => (
            <div className="py-3 border-t border-gray-100 first:border-t-0">
              <h4 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">{title}</h4>
              {children}
            </div>
          );
          const kv = (k: string, v: React.ReactNode) => (
            <div className="flex justify-between gap-4 text-sm py-0.5">
              <span className="text-gray-500">{k}</span>
              <span className="text-gray-900 font-medium text-right">{v}</span>
            </div>
          );
          const services = jobOrder.slipData?.serviceDetails;
          const serviceNotes = services ? [
            services.flooring && `Flooring: ${services.flooring}`,
            services.reupholstery && `Reupholstery: ${services.reupholstery}`,
            services.ceiling && `Ceiling: ${services.ceiling}`,
            services.sidings && `Sidings: ${services.sidings}`,
            services.seatCovers && Object.values(services.seatCovers).some(Boolean) && `Seat covers: ${[
              services.seatCovers.design, services.seatCovers.material, services.seatCovers.pocket, services.seatCovers.others,
            ].filter(Boolean).join(', ')}`,
            services.other && `Other: ${services.other}`,
          ].filter(Boolean) as string[] : [];
          return (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm px-4 py-6">
              <div className="bg-white rounded-2xl shadow-xl border border-gray-200 w-full max-w-2xl max-h-full flex flex-col">
                <div className="flex items-center gap-3 p-5 border-b border-gray-100">
                  <div className="w-10 h-10 rounded-full bg-green-100 flex items-center justify-center shrink-0">
                    <svg className="w-5 h-5 text-green-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-gray-900">Complete Job Order #{jobOrder.jobOrderId}?</h3>
                    <p className="text-sm text-gray-500">Check the summary below before marking this order as completed.</p>
                  </div>
                </div>

                <div className="overflow-y-auto px-5 py-2">
                  {section('Order', <>
                    {kv('Customer', jobOrder.customerName || '—')}
                    {kv('Vehicle', car || '—')}
                    {kv('Branch', jobOrder.branchName || '—')}
                    {kv('Created', formatDate(jobOrder.createdAt))}
                    {jobOrder.description && kv('Services', jobOrder.description)}
                    {serviceNotes.length > 0 && (
                      <ul className="mt-1 text-xs text-gray-600 list-disc pl-5 space-y-0.5">
                        {serviceNotes.map((s, i) => <li key={i}>{s}</li>)}
                      </ul>
                    )}
                  </>)}

                  {section('Work done', workLines.length === 0 ? (
                    <p className="text-sm text-gray-400 italic">No labor lines on this order.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {workLines.map((l, i) => (
                        <div key={i} className="flex items-center justify-between gap-3 text-sm">
                          <div className="min-w-0">
                            <span className="text-gray-900">{l.name || 'Labor'}</span>
                            <span className="text-gray-500"> — {l.workerName || 'no worker'}</span>
                          </div>
                          {statusChip(l.assignmentId ? l.assignmentStatus : undefined)}
                        </div>
                      ))}
                    </div>
                  ))}

                  {section('Installation', installLines.length === 0 ? (
                    <p className="text-sm text-amber-700">No installation task is recorded on this order.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {installLines.map((l, i) => (
                        <div key={i} className="flex items-center justify-between gap-3 text-sm">
                          <span className="text-gray-900">{l.name} <span className="text-gray-500">— {l.workerName || 'no worker'}</span></span>
                          {statusChip(l.assignmentId ? l.assignmentStatus : undefined)}
                        </div>
                      ))}
                    </div>
                  ))}

                  {section('Materials', materialItems.length === 0 ? (
                    <p className="text-sm text-gray-400 italic">No materials on this order.</p>
                  ) : (
                    <div className="space-y-1">
                      {materialItems.map((m, i) => (
                        <div key={i} className="flex justify-between gap-3 text-sm">
                          <span className="text-gray-900">{m.name || m.materialName}</span>
                          <span className="text-gray-600 whitespace-nowrap">
                            {m.actualQuantity != null && Number(m.actualQuantity) !== m.quantity
                              ? <>{m.actualQuantity} used <span className="text-gray-400">(planned {m.quantity})</span></>
                              : <>Qty {m.quantity}</>}
                          </span>
                        </div>
                      ))}
                      {expenseItems.map((m, i) => (
                        <div key={`e${i}`} className="flex justify-between gap-3 text-sm">
                          <span className="text-gray-900">{m.name} <span className="text-gray-400 text-xs">(other expense)</span></span>
                          <span className="text-gray-600 whitespace-nowrap">Qty {m.quantity}</span>
                        </div>
                      ))}
                    </div>
                  ))}

                  {jobOrder.extraMaterials !== undefined && section('Extra materials', extras.length === 0 ? (
                    <p className="text-sm text-gray-400 italic">No extra materials issued.</p>
                  ) : (
                    <div className="space-y-1">
                      {extras.map(x => (
                        <div key={x.id} className="flex justify-between gap-3 text-sm">
                          <span className="text-gray-900">
                            {x.materialName || '—'}{x.materialColor ? ` - ${x.materialColor}` : ''}
                            <span className="text-gray-400 text-xs"> ({x.reason})</span>
                          </span>
                          <span className="text-gray-600 whitespace-nowrap">Qty {x.quantity}</span>
                        </div>
                      ))}
                    </div>
                  ))}

                  {section('Payments', <>
                    {payments.length === 0 ? (
                      totalPaid > 0
                        ? kv('Down payment', formatCurrency(totalPaid))
                        : <p className="text-sm text-gray-400 italic">No payments recorded.</p>
                    ) : payments.map(p => (
                      <div key={p.id} className="flex justify-between gap-3 text-sm py-0.5">
                        <span className="text-gray-600">
                          {formatDate(p.createdAt)} · <span className="capitalize">{p.paymentMethod.replace(/_/g, ' ')}</span>
                          {p.referenceNumber && <span className="text-gray-400"> · Ref {p.referenceNumber}</span>}
                        </span>
                        <span className="text-gray-900 font-medium whitespace-nowrap">{formatCurrency(p.amount)}</span>
                      </div>
                    ))}
                    <div className="mt-2 pt-2 border-t border-dashed border-gray-200">
                      {showPriceBreakdown && kv('Price', formatCurrency(price.subtotal))}
                      {price.discount > 0 && kv(`Discount (${price.discountPercent}%)`, `− ${formatCurrency(price.discount)}`)}
                      {price.vat > 0 && kv(`VAT (${price.vatPercent}%)`, formatCurrency(price.vat))}
                      {kv('Total', formatCurrency(jobOrder.totalPrice || 0))}
                      {kv('Amount paid', formatCurrency(totalPaid))}
                      {kv('Balance', <span className={isFullySettled ? 'text-green-700' : 'text-red-600'}>
                        {isFullySettled ? 'Fully paid' : formatCurrency(remainingBalance)}</span>)}
                    </div>
                  </>)}

                  {unfinishedWorkers > 0 && (
                    <div className="my-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
                      {unfinishedWorkers} worker task{unfinishedWorkers > 1 ? 's are' : ' is'} not finished yet in Worker Management.
                    </div>
                  )}
                </div>

                <div className="flex gap-3 justify-end p-5 border-t border-gray-100">
                  <button
                    onClick={() => setShowCompleteSummary(false)}
                    className="px-4 py-2 rounded-lg border border-gray-200 text-gray-700 text-sm font-medium hover:bg-gray-100 transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={async () => { setShowCompleteSummary(false); await updateStatus('completed'); }}
                    disabled={updating || !isFullySettled}
                    className="px-4 py-2 rounded-lg bg-green-600 hover:bg-green-700 text-white text-sm font-medium transition-colors disabled:opacity-50"
                  >
                    Yes, Mark Complete
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

        {/* Info Cards Row */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 mb-5">
          {/* Customer Info */}
          <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-5">
            <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wide mb-4 flex items-center gap-2">
              <svg className="w-4 h-4 text-[#011c72]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
              </svg>
              Customer
            </h2>
            <div className="space-y-2.5">
              <div>
                <p className="text-xs text-gray-400">Name</p>
                <p className="text-sm font-semibold text-gray-900">{jobOrder.customerName}</p>
              </div>
              <div>
                <p className="text-xs text-gray-400">Phone</p>
                <p className="text-sm font-medium text-gray-700">{jobOrder.customerPhone || 'N/A'}</p>
              </div>
              <div>
                <p className="text-xs text-gray-400">Email</p>
                <p className="text-sm font-medium text-gray-700">{jobOrder.customerEmail || 'N/A'}</p>
              </div>
              <div>
                <p className="text-xs text-gray-400">Address</p>
                <p className="text-sm font-medium text-gray-700">{jobOrder.customerAddress || 'N/A'}</p>
              </div>
            </div>
          </div>

          {/* Vehicle Info */}
          <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-5">
            <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wide mb-4 flex items-center gap-2">
              <svg className="w-4 h-4 text-[#011c72]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 17a2 2 0 11-4 0 2 2 0 014 0zM19 17a2 2 0 11-4 0 2 2 0 014 0zM13 16V6a1 1 0 00-1-1H4a1 1 0 00-1 1v10a1 1 0 001 1h1m8-1a1 1 0 01-1 1H9m4-1V8a1 1 0 011-1h2.586a1 1 0 01.707.293l3.414 3.414a1 1 0 01.293.707V16a1 1 0 01-1 1h-1m-6-1a1 1 0 001 1h1M5 17a2 2 0 104 0m-4 0a2 2 0 114 0m6 0a2 2 0 104 0m-4 0a2 2 0 114 0" />
              </svg>
              Vehicle
            </h2>
            <div className="space-y-2.5">
              <div>
                <p className="text-xs text-gray-400">Make & Model</p>
                <p className="text-sm font-semibold text-gray-900">
                  {jobOrder.vehicleInfo ? `${jobOrder.vehicleInfo.make} ${jobOrder.vehicleInfo.model}` : 'N/A'}
                </p>
              </div>
              <div>
                <p className="text-xs text-gray-400">Year</p>
                <p className="text-sm font-medium text-gray-700">{jobOrder.vehicleInfo?.year || 'N/A'}</p>
              </div>
              <div>
                <p className="text-xs text-gray-400">Color</p>
                <p className="text-sm font-medium text-gray-700">{jobOrder.vehicleInfo?.color || 'N/A'}</p>
              </div>
              <div>
                <p className="text-xs text-gray-400">Plate Number</p>
                <p className="text-sm font-medium text-gray-700">{jobOrder.vehicleInfo?.plateNumber || 'N/A'}</p>
              </div>
            </div>
          </div>

          {/* Service Info */}
          <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-5">
            <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wide mb-4 flex items-center gap-2">
              <svg className="w-4 h-4 text-[#011c72]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 13.255A23.931 23.931 0 0112 15c-3.183 0-6.22-.62-9-1.745M16 6V4a2 2 0 00-2-2h-4a2 2 0 00-2 2v2m4 6h.01M5 20h14a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
              </svg>
              Service
            </h2>
            <div className="space-y-2.5">
              <div>
                <p className="text-xs text-gray-400">Description</p>
                <p className="text-sm font-semibold text-gray-900">{jobOrder.description || 'N/A'}</p>
              </div>
              <div>
                <p className="text-xs text-gray-400">Estimated Completion</p>
                <p className="text-sm font-medium text-gray-700">
                  {jobOrder.estimatedCompletion ? formatDate(jobOrder.estimatedCompletion) : 'Not set'}
                </p>
              </div>
              <div>
                <p className="text-xs text-gray-400">Line Items</p>
                <p className="text-sm font-medium text-gray-700">{jobOrder.items.length} item(s)</p>
              </div>
            </div>
          </div>
        </div>

        {/* ── Job Order Slip ── */}
        <div className="mb-5 bg-white rounded-xl shadow-sm border border-gray-200 p-5">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
              <svg className="w-5 h-5 text-[#011c72]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
              Job Order Slip
            </h2>
            <button
              type="button"
              onClick={saveSlip}
              disabled={savingSlip}
              className="px-4 py-1.5 bg-[#011c72] hover:bg-[#01268c] text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-50"
            >
              {savingSlip ? 'Saving...' : 'Save Slip'}
            </button>
          </div>
          {slipMessage && (
            <p role={slipMessage.ok ? 'status' : 'alert'}
              className={`-mt-2 mb-3 text-sm text-right ${slipMessage.ok ? 'text-green-700' : 'text-red-600'}`}>
              {slipMessage.text}
            </p>
          )}

          {/* Auto-filled header info (read-only) */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-5 p-4 bg-gray-50 rounded-xl border border-gray-200 text-sm">
            <div>
              <p className="text-xs font-semibold text-gray-400 uppercase">BRANCH</p>
              <p className="font-medium text-gray-900 mt-0.5">{jobOrder.branchName || '—'}</p>
            </div>
            <div>
              <p className="text-xs font-semibold text-gray-400 uppercase">CAR</p>
              <p className="font-medium text-gray-900 mt-0.5">
                {jobOrder.vehicleInfo ? `${jobOrder.vehicleInfo.make} ${jobOrder.vehicleInfo.model}`.trim() : '—'}
              </p>
            </div>
            <div>
              <p className="text-xs font-semibold text-gray-400 uppercase">YR</p>
              <p className="font-medium text-gray-900 mt-0.5">{jobOrder.vehicleInfo?.year || '—'}</p>
            </div>
            <div>
              <p className="text-xs font-semibold text-gray-400 uppercase">J.O#</p>
              <p className="font-medium text-[#011c72] mt-0.5">{jobOrder.jobOrderId}</p>
            </div>
            <div>
              <p className="text-xs font-semibold text-gray-400 uppercase">DUE</p>
              <p className="font-medium text-gray-900 mt-0.5">
                {jobOrder.estimatedCompletion ? formatDate(jobOrder.estimatedCompletion) : '—'}
              </p>
            </div>
            <div>
              <p className="text-xs font-semibold text-gray-400 uppercase">STATUS</p>
              <p className="font-medium text-gray-900 mt-0.5 capitalize">{jobOrder.status.replace(/_/g, ' ')}</p>
            </div>
          </div>

          {/* DES: Row descriptions */}
          <div className="mb-5">
            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">DES — Seat Row Descriptions</p>
            <SeatRowsEditor rows={slipRows} onChange={setSlipRows} />
          </div>

          {/* Material Descriptions */}
          <div className="mb-5">
            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">Material Description</p>
            <div className="grid grid-cols-3 gap-3">
              {[
                { label: 'CENTER', value: slipCenter, set: setSlipCenter },
                { label: 'SIDES', value: slipSides, set: setSlipSides },
                { label: 'BACK', value: slipBack, set: setSlipBack },
              ].map(({ label, value, set }) => (
                <div key={label}>
                  <label className="block text-xs text-gray-500 mb-1">{label}</label>
                  <input type="text" value={value} onChange={(e) => set(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-gray-200 bg-white text-sm text-gray-900 focus:ring-2 focus:ring-[#011c72] focus:border-transparent" />
                </div>
              ))}
            </div>
          </div>

          {/* Detail fields */}
          <div className="mb-5">
            {/* Same as the New Job Order slip: pockets (a count) and whether the job has a
                logo. D.Stitch / Piping are no longer asked; older values are kept on save. */}
            <div className="grid grid-cols-2 gap-3 items-end">
              <div>
                <label htmlFor="detail-slip-pockets" className="block text-xs text-gray-500 mb-1">POCKETS</label>
                <input id="detail-slip-pockets" type="text" inputMode="numeric" value={slipPockets}
                  onChange={(e) => setSlipPockets(e.target.value.replace(/\D/g, '').slice(0, 3))}
                  placeholder="0"
                  className="w-full px-3 py-2 rounded-lg border border-gray-200 bg-white text-sm text-gray-900 focus:ring-2 focus:ring-[#011c72] focus:border-transparent" />
              </div>
              <label className="inline-flex items-center gap-2 py-2 text-sm text-gray-700 cursor-pointer select-none">
                <input type="checkbox" checked={!!slipLogo && slipLogo.toLowerCase() !== 'no'}
                  onChange={(e) => setSlipLogo(e.target.checked ? 'Yes' : '')}
                  className="w-4 h-4 rounded border-gray-300 text-[#011c72]" />
                LOGO
              </label>
            </div>
          </div>

          {/* Specification */}
          <div className={seesLaborCost ? 'mb-5' : ''}>
            <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Specification</label>
            <textarea
              value={slipSpec}
              onChange={(e) => setSlipSpec(e.target.value)}
              rows={2}
              placeholder="Additional specifications..."
              className="w-full px-3 py-2 rounded-lg border border-gray-200 bg-white text-sm text-gray-900 focus:ring-2 focus:ring-[#011c72] focus:border-transparent resize-none"
            />
          </div>

          {/* Cutter & Sewer: read from the Cutting / Sewing lines in Workers & Labor below,
              which is the one place to change them (so the slip and the tasks always agree) */}
          {seesLaborCost && (
            <div className="grid grid-cols-2 gap-4">
              {[
                { label: 'CUTTER', names: slipWorkerNames('cutter') },
                { label: 'SEWER', names: slipWorkerNames('sewer') },
              ].map(({ label, names }) => (
                <div key={label}>
                  <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">{label}</p>
                  <p className="px-3 py-2 rounded-lg border border-gray-100 bg-gray-50 text-sm text-gray-900 min-h-[38px]">
                    {names || <span className="text-gray-400">Not assigned</span>}
                  </p>
                </div>
              ))}
              <p className="no-print col-span-2 text-xs text-gray-400 -mt-2">
                Change the cutter or sewer in Workers &amp; Labor below.
              </p>
            </div>
          )}
        </div>

        {/* ── Workers & Labor ── one list shared with Worker Management */}
        {canViewLabor && (
          <div className="no-print mb-5 bg-white rounded-xl shadow-sm border border-gray-200 p-5">
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 mb-4">
              <div>
                <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
                  <svg className="w-5 h-5 text-[#011c72]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z" />
                  </svg>
                  Workers &amp; Labor
                </h2>
                <p className="text-xs text-gray-500 mt-1 max-w-2xl">
                  {seesLaborCost
                    ? <>Who is doing the work{SHOW_LABOR_PAY && ' and what it costs'}. These are the same assignments as in Worker Management —
                      a worker added in either place shows up in both. Workers start and finish their tasks from their own
                      account{SHOW_LABOR_PAY && ', and what they were actually paid is filled in here once an administrator approves the work'}.</>
                    : 'Who is working on this job and how far along each task is.'}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {can(...WORKER_MANAGEMENT_PERMS) && (
                  <button type="button" onClick={() => router.push('/worker-dashboard')}
                    className="px-3 py-1.5 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50 text-xs font-medium transition-colors">
                    Open Worker Management
                  </button>
                )}
                {canEditLabor && (
                  <>
                    <button type="button" onClick={addLaborPart}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-[#c7d2f5] text-[#011c72] hover:bg-[#eef1fb] text-xs font-medium transition-colors">
                      <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                      </svg>
                      Assign Worker
                    </button>
                    <button type="button" onClick={saveOrderParts} disabled={savingParts}
                      className="px-4 py-1.5 rounded-lg bg-[#011c72] text-white hover:bg-[#01268c] disabled:opacity-50 text-xs font-semibold transition-colors">
                      {savingParts ? 'Saving…' : 'Save'}
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="overflow-x-auto border border-gray-200 rounded-lg">
              <table className={`w-full ${!seesLaborCost ? 'min-w-[480px]' : SHOW_LABOR_PAY ? 'min-w-[760px]' : 'min-w-[560px]'}`}>
                <thead className="bg-gray-50">
                  <tr>
                    <th className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-[24%]">Task</th>
                    <th className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-[22%]">Worker</th>
                    <th className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Status</th>
                    {seesLaborCost && (
                      <>
                        <th className="px-3 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider w-32">Time / Qty</th>
                        {SHOW_LABOR_PAY && (<>
                          <th className="px-3 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider w-28">Rate (₱)</th>
                          <th className="px-3 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider w-28">Cost</th>
                        </>)}
                        <th className="px-3 py-3 w-12"></th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 bg-white">
                  {editingParts.map((part, globalIndex) => {
                    if (part.category !== 'labor') return null;
                    const lineTotal = (Number(part.quantity) || 0) * (Number(part.laborCost) || 0);
                    const lineWorker = managedWorkers.find(w => w.id === part.workerId);
                    const unit = PAY_UNIT[lineWorker?.payMode || 'per_hour'];
                    // Once the worker has started, the line is the record of their work
                    const started = part.assignmentStatus === 'in_progress' || part.assignmentStatus === 'submitted'
                      || part.assignmentStatus === 'completed';
                    const editable = canEditLabor && !started;
                    const status = !part.workerId
                      ? { label: 'No worker', cls: 'bg-gray-100 text-gray-500' }
                      : !part.assignmentId
                      ? { label: 'Not saved yet', cls: 'bg-amber-50 text-amber-700 border border-amber-200' }
                      : part.assignmentStatus === 'completed'
                      ? { label: 'Done', cls: 'bg-green-100 text-green-700' }
                      : part.assignmentStatus === 'submitted'
                      ? { label: 'To approve', cls: 'bg-amber-100 text-amber-800' }
                      : part.assignmentStatus === 'in_progress'
                      ? { label: 'In progress', cls: 'bg-blue-100 text-blue-700' }
                      : { label: 'Pending', cls: 'bg-[#eef1fb] text-[#011c72]' };
                    return (
                      <tr key={`labor-${globalIndex}`}>
                        <td className="px-3 py-3">
                          {editable ? (
                            <input type="text" value={part.name}
                              onChange={(e) => updateOrderPart(globalIndex, 'name', e.target.value)}
                              className={inputClass} placeholder="e.g. Sewing seat covers" />
                          ) : (
                            <p className="text-sm text-gray-900">{part.name || '—'}</p>
                          )}
                        </td>
                        <td className="px-3 py-3">
                          {editable ? (
                            <select
                              value={part.workerId || ''}
                              onChange={(e) => {
                                const wid = parseInt(e.target.value) || undefined;
                                const found = managedWorkers.find(w => w.id === wid);
                                // The rate is always the worker's own (set in Worker Management)
                                setEditingParts(prev => prev.map((p, i) => i !== globalIndex ? p : {
                                  ...p,
                                  workerId: wid,
                                  workerName: found?.name ?? '',
                                  laborCost: found ? found.ratePerHour : 0,
                                }));
                              }}
                              className={inputClass}
                            >
                              <option value="">— Select worker —</option>
                              {managedWorkers.map(w => (
                                <option key={w.id} value={w.id}>{w.name} ({w.workType.replace(/_/g, ' ')})</option>
                              ))}
                              {/* Keep a since-deactivated worker visible on lines that already name them */}
                              {part.workerId && !lineWorker && (
                                <option value={part.workerId}>{part.workerName || 'Inactive worker'}</option>
                              )}
                            </select>
                          ) : (
                            <p className="text-sm text-gray-900">{part.workerName || lineWorker?.name || '—'}</p>
                          )}
                        </td>
                        <td className="px-3 py-3">
                          <span className={`inline-block px-2 py-0.5 rounded-full text-xs font-medium ${status.cls}`}>{status.label}</span>
                          {part.scheduledDate && (
                            <p className="text-[10px] text-gray-400 mt-0.5">for {formatDate(part.scheduledDate)}</p>
                          )}
                        </td>
                        {seesLaborCost && (
                          <>
                            <td className="px-3 py-3 text-right">
                              {editable ? (
                                <input type="number" min="0" step="0.5" value={part.quantity}
                                  onChange={(e) => updateOrderPart(globalIndex, 'quantity', e.target.value)}
                                  className="w-16 px-2 py-2 rounded-lg border border-gray-200 bg-white text-sm text-gray-900 text-right"
                                  aria-label={unit.qty} />
                              ) : part.hoursWorked != null ? (
                                // The time the worker recorded replaces the plan
                                <p className="text-sm text-gray-900 whitespace-nowrap">{formatDuration(part.hoursWorked)}</p>
                              ) : (
                                <p className="text-sm text-gray-900">{part.quantity}</p>
                              )}
                              <p className="text-[10px] text-gray-400 mt-0.5">
                                {part.hoursWorked != null
                                  ? (part.assignmentStatus === 'submitted' ? 'submitted' : 'worked')
                                  : `planned ${unit.qty.toLowerCase()}`}
                              </p>
                            </td>
                            {SHOW_LABOR_PAY && (<>
                            {/* The worker's rate from Worker Management: changed there, not here */}
                            <td className="px-3 py-3 text-right" title="Set in Worker Management">
                              <p className="text-sm text-gray-900">{formatCurrency(Number(part.laborCost) || 0)}</p>
                              <p className="text-[10px] text-gray-400 mt-0.5">{unit.rate.toLowerCase()}</p>
                            </td>
                            <td className="px-3 py-3 text-right text-sm">
                              {part.actualLaborCost != null ? (
                                <>
                                  <p className="font-semibold text-green-700" title="What the worker was paid when they finished">
                                    {formatCurrency(part.actualLaborCost)}
                                  </p>
                                  <p className="text-[10px] text-gray-400">paid · est. {formatCurrency(lineTotal)}</p>
                                </>
                              ) : (
                                <>
                                  <p className="font-semibold text-gray-900">{formatCurrency(lineTotal)}</p>
                                  <p className="text-[10px] text-gray-400">estimate</p>
                                </>
                              )}
                            </td>
                            </>)}
                            <td className="px-3 py-3 text-center">
                              {editable && (
                                <button type="button" onClick={() => removeOrderPart(globalIndex)}
                                  className="p-1.5 text-red-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                                  title={part.assignmentId ? 'Remove (also unassigns the worker)' : 'Remove'}
                                  aria-label="Remove labor line">
                                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                  </svg>
                                </button>
                              )}
                            </td>
                          </>
                        )}
                      </tr>
                    );
                  })}
                  {!editingParts.some(p => p.category === 'labor') && (
                    <tr>
                      <td colSpan={!seesLaborCost ? 3 : SHOW_LABOR_PAY ? 7 : 5} className="px-4 py-6 text-center text-sm text-gray-400">
                        No workers on this job yet.
                        {canEditLabor && ' Click "Assign Worker", or drag the job onto a worker in Worker Management.'}
                      </td>
                    </tr>
                  )}
                </tbody>
                {SHOW_LABOR_PAY && seesLaborCost && editingParts.some(p => p.category === 'labor') && (
                  <tfoot className="bg-[#eef1fb]">
                    <tr>
                      <td colSpan={5} className="px-3 py-2.5 text-right text-xs font-semibold text-[#011c72] uppercase tracking-wide">
                        Labor Cost
                        {laborPartsCost !== laborPartsTotal && (
                          <span className="block normal-case font-normal text-[11px] text-gray-500">estimate {formatCurrency(laborPartsTotal)}, using actual pay where done</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right text-sm font-bold text-[#011c72]">{formatCurrency(laborPartsCost)}</td>
                      <td></td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
            {canEditLabor && editingParts.some(p => p.category === 'labor' && p.workerId && !p.assignmentId) && (
              <p className="mt-3 text-xs text-amber-700">Click Save to assign the new worker(s).</p>
            )}
            {partsMsg && <p className="mt-3 text-sm text-green-700">{partsMsg}</p>}
            {partsError && <p role="alert" className="mt-3 text-sm text-red-600">Not saved: {partsError}</p>}
          </div>
        )}

        {/* ── Admin: Materials, Expenses & Price ── */}
        {canEditParts && (
          <div className="no-print mb-5 bg-white rounded-xl shadow-sm border border-gray-200 p-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6">
              <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
                <svg className="w-5 h-5 text-[#011c72]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
                </svg>
                Materials, Expenses &amp; Price
              </h2>
              <button
                type="button"
                onClick={saveOrderParts}
                disabled={savingParts}
                className="px-4 py-2 rounded-lg bg-[#011c72] text-white hover:bg-[#01268c] disabled:opacity-50 text-sm font-medium transition-colors"
              >
                {savingParts ? 'Saving...' : 'Save'}
              </button>
            </div>

            {/* ── Materials Section ── */}
            <div className="mb-8">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-gray-700 flex items-center gap-2">
                  <span className="w-2.5 h-2.5 rounded-full bg-blue-500 inline-block"></span>
                  Materials
                </h3>
                <button
                  type="button"
                  onClick={addMaterialPart}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-blue-200 text-blue-700 hover:bg-blue-50 text-xs font-medium transition-colors"
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                  </svg>
                  Add Material
                </button>
              </div>

              <div className="overflow-x-auto border border-gray-200 rounded-lg">
                <table className="w-full min-w-[640px]">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-[40%]">Material / Part</th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider w-20">Qty</th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider w-32">Unit Cost (₱)</th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider w-28">Line Total</th>
                      <th className="px-4 py-3 w-16"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 bg-white">
                    {editingParts.map((part, globalIndex) => {
                      if (part.category !== 'material') return null;
                      const lineTotal = (Number(part.quantity) || 0) * (Number(part.materialCost) || 0);
                      return (
                        <tr key={`material-${globalIndex}`}>
                          <td className="px-4 py-3">
                            <div className="space-y-1.5">
                              <select
                                value={part.materialSource === 'custom' ? 'custom' : (part.materialId || '')}
                                onChange={(e) => updateOrderPartMaterialSource(globalIndex, e.target.value)}
                                className={inputClass}
                              >
                                <option value="">Select inventory material</option>
                                {inventoryMaterials.map((material) => (
                                  <option key={material.id} value={material.id}>
                                    {material.materialType}{material.color ? ` - ${material.color}` : ''}{material.pattern ? ` (${material.pattern})` : ''} — Stock: {material.stockQuantity}
                                  </option>
                                ))}
                                {canCreateNewMaterial && <option value="custom">+ Add new material</option>}
                              </select>
                              {part.materialSource === 'custom' && canCreateNewMaterial ? (
                                <input
                                  type="text"
                                  value={part.name}
                                  onChange={(e) => updateOrderPart(globalIndex, 'name', e.target.value)}
                                  className={inputClass}
                                  placeholder="New material name"
                                />
                              ) : (
                                <p className="text-xs text-gray-400 pl-1">
                                  {part.name || 'No material selected'}
                                </p>
                              )}
                            </div>
                          </td>
                          <td className="px-4 py-3 text-right">
                            <input
                              type="number"
                              min="0"
                              step="1"
                              value={part.quantity}
                              onChange={(e) => updateOrderPart(globalIndex, 'quantity', e.target.value)}
                              className="w-16 px-2 py-2 rounded-lg border border-gray-200 bg-white text-sm text-gray-900 text-right"
                            />
                          </td>
                          <td className="px-4 py-3 text-right">
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={part.materialCost || 0}
                              onChange={(e) => updateOrderPart(globalIndex, 'materialCost', e.target.value)}
                              className="w-28 px-2 py-2 rounded-lg border border-gray-200 bg-white text-sm text-gray-900 text-right"
                            />
                          </td>
                          <td className="px-4 py-3 text-right text-sm font-semibold text-gray-900">
                            {formatCurrency(lineTotal)}
                          </td>
                          <td className="px-4 py-3 text-center">
                            <button
                              type="button"
                              onClick={() => removeOrderPart(globalIndex)}
                              className="p-1.5 text-red-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                              title="Remove"
                            >
                              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                              </svg>
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                    {!editingParts.some(p => p.category === 'material') && (
                      <tr>
                        <td colSpan={5} className="px-4 py-6 text-center text-sm text-gray-400">
                          No materials added yet. Click &quot;Add Material&quot; to begin.
                        </td>
                      </tr>
                    )}
                  </tbody>
                  {editingParts.some(p => p.category === 'material') && (
                    <tfoot className="bg-blue-50">
                      <tr>
                        <td colSpan={3} className="px-4 py-2.5 text-right text-xs font-semibold text-blue-700 uppercase tracking-wide">
                          Materials Subtotal
                        </td>
                        <td className="px-4 py-2.5 text-right text-sm font-bold text-blue-700">
                          {formatCurrency(materialPartsTotal)}
                        </td>
                        <td></td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            </div>

            {/* ── Other Expenses (only shown once one is added) ── */}
            {editingParts.some(p => p.category === 'expense') ? (
              <div className="mb-6">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="text-sm font-semibold text-gray-700 flex items-center gap-2">
                    <span className="w-2.5 h-2.5 rounded-full bg-amber-500 inline-block"></span>
                    Other Expenses
                  </h3>
                  <button
                    type="button"
                    onClick={addExpensePart}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-amber-200 text-amber-700 hover:bg-amber-50 text-xs font-medium transition-colors"
                  >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                    </svg>
                    Add Expense
                  </button>
                </div>
                <div className="overflow-x-auto border border-gray-200 rounded-lg">
                  <table className="w-full min-w-[560px]">
                    <thead className="bg-gray-50">
                      <tr>
                        <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-[45%]">Expense</th>
                        <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider w-20">Qty</th>
                        <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider w-32">Cost / Unit (₱)</th>
                        <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider w-28">Line Total</th>
                        <th className="px-4 py-3 w-16"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 bg-white">
                      {editingParts.map((part, globalIndex) => {
                        if (part.category !== 'expense') return null;
                        return (
                          <tr key={`expense-${globalIndex}`}>
                            <td className="px-4 py-3">
                              <input type="text" value={part.name}
                                onChange={(e) => updateOrderPart(globalIndex, 'name', e.target.value)}
                                className={inputClass} placeholder="e.g. Thread, glue, delivery fee" />
                            </td>
                            <td className="px-4 py-3 text-right">
                              <input type="number" min="0" step="1" value={part.quantity}
                                onChange={(e) => updateOrderPart(globalIndex, 'quantity', e.target.value)}
                                className="w-16 px-2 py-2 rounded-lg border border-gray-200 bg-white text-sm text-gray-900 text-right" />
                            </td>
                            <td className="px-4 py-3 text-right">
                              <input type="number" min="0" step="0.01" value={part.materialCost || 0}
                                onChange={(e) => updateOrderPart(globalIndex, 'materialCost', e.target.value)}
                                className="w-28 px-2 py-2 rounded-lg border border-gray-200 bg-white text-sm text-gray-900 text-right" />
                            </td>
                            <td className="px-4 py-3 text-right text-sm font-semibold text-gray-900">
                              {formatCurrency((Number(part.quantity) || 0) * (Number(part.materialCost) || 0))}
                            </td>
                            <td className="px-4 py-3 text-center">
                              <button type="button" onClick={() => removeOrderPart(globalIndex)}
                                className="p-1.5 text-red-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors" title="Remove">
                                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                </svg>
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot className="bg-amber-50">
                      <tr>
                        <td colSpan={3} className="px-4 py-2.5 text-right text-xs font-semibold text-amber-700 uppercase tracking-wide">Expenses Subtotal</td>
                        <td className="px-4 py-2.5 text-right text-sm font-bold text-amber-700">{formatCurrency(expensePartsTotal)}</td>
                        <td></td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>
            ) : (
              <button type="button" onClick={addExpensePart}
                className="mb-6 text-xs font-medium text-amber-700 hover:underline">
                + Add other expense (thread, glue, delivery…)
              </button>
            )}

            {/* ── Price: before discount → discount → VAT → total ── */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-4 border-t border-gray-100">
              <div className="md:col-span-2 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1.5">Price for the work</label>
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">₱</span>
                      <input
                        type="number" min="0" max={MAX_JOB_ORDER_PRICE} step="0.01"
                        value={editedSubtotal}
                        onChange={(e) => {
                          // Up to 8 digits (under ₱100M): longer input is ignored
                          if (isValidPriceInput(e.target.value)) setEditedSubtotal(e.target.value);
                        }}
                        className="w-full pl-7 pr-4 py-2.5 rounded-lg border border-gray-200 bg-white text-gray-900 focus:ring-2 focus:ring-[#011c72] focus:border-transparent text-sm"
                      />
                    </div>
                    <p className="text-xs text-gray-400 mt-1">VAT included, before discount; up to ₱99,999,999.99</p>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1.5">Discount</label>
                    <div className="relative">
                      <input
                        type="number" min="0" max="100" step="0.5"
                        value={editedDiscount}
                        onChange={(e) => setEditedDiscount(e.target.value)}
                        placeholder="0"
                        className="w-full pl-3 pr-8 py-2.5 rounded-lg border border-gray-200 bg-white text-gray-900 focus:ring-2 focus:ring-[#011c72] focus:border-transparent text-sm"
                      />
                      <span className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">%</span>
                    </div>
                  </div>
                </div>
                <label className="inline-flex items-center gap-2 text-sm text-gray-700 cursor-pointer select-none">
                  <input type="checkbox" checked={vatOn} onChange={(e) => setVatOn(e.target.checked)}
                    className="w-4 h-4 rounded border-gray-300 text-[#011c72]" />
                  Price includes {Number(jobOrder.vatPercent) || vatRate}% VAT
                </label>
                {computedPartsTotal > 0 && (
                  <p className="text-xs text-gray-500">
                    Job cost so far: <span className="font-semibold text-gray-700">{formatCurrency(computedPartsTotal)}</span>
                    {editPrice.net > 0 && (
                      <> · margin at this price (before VAT):{' '}
                        <span className={`font-semibold ${editPrice.net >= computedPartsTotal ? 'text-green-700' : 'text-red-600'}`}>
                          {(((editPrice.net - computedPartsTotal) / editPrice.net) * 100).toFixed(1)}%
                        </span>
                      </>
                    )}
                  </p>
                )}
              </div>
              <div className="bg-gray-50 rounded-lg p-4 text-sm space-y-1">
                <div className="flex justify-between text-gray-600"><span>Price</span><span>{formatCurrency(editPrice.subtotal)}</span></div>
                {editPrice.discount > 0 && (
                  <div className="flex justify-between text-green-700"><span>Discount ({editDiscountPct}%)</span><span>− {formatCurrency(editPrice.discount)}</span></div>
                )}
                <div className="flex justify-between pt-1.5 mt-1 border-t border-gray-200 font-bold text-gray-900">
                  <span>Total</span><span className="text-lg">{formatCurrency(editPrice.total)}</span>
                </div>
                {editPrice.vat > 0 && (
                  <div className="flex justify-between text-xs text-gray-500"><span>Includes VAT ({editVatPct}%)</span><span>{formatCurrency(editPrice.vat)}</span></div>
                )}
              </div>
            </div>
            {partsMsg && <p className="mt-3 text-sm text-green-700">{partsMsg}</p>}
            {partsError && <p role="alert" className="mt-3 text-sm text-red-600">Not saved: {partsError}</p>}
          </div>
        )}

        {/* ── Cost Breakdown (read-only view) ── */}
        {canEditParts && (
          <div className="no-print mb-5 bg-white rounded-xl shadow-sm border border-gray-200 p-5">
            <h2 className="text-base font-semibold text-gray-900 mb-4 flex items-center gap-2">
              <svg className="w-5 h-5 text-[#011c72]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 7h6m0 10v-3m-3 3h.01M9 17h.01M9 14h.01M12 14h.01M15 11h.01M12 11h.01M9 11h.01M7 21h10a2 2 0 002-2V5a2 2 0 00-2-2H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
              </svg>
              Cost Breakdown
            </h2>

            {costItems.length > 0 ? (
              <div className="overflow-x-auto border border-gray-200 rounded-lg mb-5">
                <table className="w-full min-w-[600px]">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Material / Item</th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider">Qty</th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider">Unit Price</th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-blue-500 uppercase tracking-wider">Material Cost</th>
                      {SHOW_LABOR_PAY && <th className="px-4 py-3 text-right text-xs font-medium text-amber-500 uppercase tracking-wider">Labor Cost</th>}
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider">Line Price</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {costItems.map((item, index) => (
                      <tr key={`${item.name}-${index}`} className="hover:bg-gray-50 transition-colors">
                        <td className="px-4 py-3 text-sm font-medium text-gray-900">{item.name || `Item ${index + 1}`}</td>
                        <td className="px-4 py-3 text-sm text-right text-gray-600">{item.quantity}</td>
                        <td className="px-4 py-3 text-sm text-right text-gray-600">{formatCurrency(item.unitPrice)}</td>
                        <td className="px-4 py-3 text-sm text-right text-blue-600">{formatCurrency(item.lineMaterialCost + item.lineExpenseCost)}</td>
                        {SHOW_LABOR_PAY && (
                        <td className="px-4 py-3 text-sm text-right text-[#011c72]">
                          {formatCurrency(item.lineLaborCost)}
                          {item.hasActualLabor && <span className="block text-[10px] text-green-700">actual pay</span>}
                        </td>
                        )}
                        <td className="px-4 py-3 text-sm text-right font-semibold text-gray-900">{formatCurrency(item.linePrice)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-sm text-gray-500 mb-5">No material or item details recorded for this order.</p>
            )}

            <div className={`grid gap-4 ${SHOW_LABOR_PAY ? 'grid-cols-2 md:grid-cols-4' : 'grid-cols-1 sm:grid-cols-3'}`}>
              <div className="bg-blue-50 rounded-xl p-4 text-center border border-blue-100">
                <p className="text-xs font-medium text-blue-600 mb-1">Material Cost</p>
                <p className="text-xl font-bold text-blue-700">{formatCurrency(materialSubtotal)}</p>
              </div>
              {SHOW_LABOR_PAY && (
              <div className="bg-[#eef1fb] rounded-xl p-4 text-center border border-[#dde6ff]">
                <p className="text-xs font-medium text-[#011c72] mb-1">Labor Cost</p>
                <p className="text-xl font-bold text-[#011c72]">{formatCurrency(laborSubtotal)}</p>
                {anyActualLabor && laborEstimateTotal !== laborSubtotal && (
                  <p className="text-[11px] text-gray-500 mt-0.5">est. {formatCurrency(laborEstimateTotal)}</p>
                )}
              </div>
              )}
              <div className="bg-amber-50 rounded-xl p-4 text-center border border-amber-100">
                <p className="text-xs font-medium text-amber-700 mb-1">Other Expenses</p>
                <p className="text-xl font-bold text-amber-700">{formatCurrency(expenseSubtotal)}</p>
              </div>
              <div className="bg-white rounded-xl p-4 text-center border-2 border-gray-200">
                <p className="text-xs font-medium text-gray-500 mb-1">TOTAL PRICE</p>
                <p className="text-2xl font-bold text-gray-900">{formatCurrency(jobOrder.totalPrice || 0)}</p>
              </div>
            </div>

            {actualExpenses > 0 && (
              <div className="mt-5 pt-5 border-t border-gray-100">
                <p className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">Where the cost goes</p>
                <CostDonut parts={costParts} formatCurrency={formatCurrency} />
              </div>
            )}
          </div>
        )}

        {/* ── Extra Materials (internal cost, not billed to the customer) ── */}
        {jobOrder.extraMaterials !== undefined && (
          <div className="no-print mb-5 bg-white rounded-xl shadow-sm border border-gray-200 p-5">
            <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
              <div>
                <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
                  <svg className="w-5 h-5 text-red-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                  </svg>
                  Extra Materials
                </h2>
                <p className="text-xs text-gray-500 mt-1">
                  Material used beyond the plan, such as a recut after a mistake. It is taken from stock and added to
                  this job&apos;s actual cost. The customer&apos;s price does not change.
                </p>
              </div>
              {canIssueExtra && workStarted && (
                <button
                  type="button"
                  onClick={openExtra}
                  className="inline-flex items-center px-3 py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg text-sm font-medium transition-colors"
                >
                  + Issue Extra Materials
                </button>
              )}
            </div>
            {extraMsg && <p className="mb-3 text-sm text-green-700">{extraMsg}</p>}
            {jobOrder.extraMaterials.length === 0 ? (
              <p className="text-sm text-gray-500">
                No extra materials issued.
                {canIssueExtra && !workStarted && ' Extra materials can be issued once work on this order has started.'}
              </p>
            ) : (
              <div className="overflow-x-auto border border-gray-200 rounded-lg">
                <table className="w-full min-w-[640px]">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Date</th>
                      <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Material</th>
                      <th className="px-4 py-2 text-right text-xs font-medium text-gray-500 uppercase">Qty</th>
                      <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Reason</th>
                      <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Worker</th>
                      <th className="px-4 py-2 text-right text-xs font-medium text-gray-500 uppercase">Cost</th>
                      {canIssueExtra && <th className="px-2 py-2 w-16"></th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {jobOrder.extraMaterials.map(x => (
                      <tr key={x.id}>
                        <td className="px-4 py-2 text-sm text-gray-600 whitespace-nowrap">{formatDate(x.createdAt)}</td>
                        <td className="px-4 py-2 text-sm text-gray-900">
                          {x.materialName || '—'}{x.materialColor ? ` - ${x.materialColor}` : ''}
                        </td>
                        <td className="px-4 py-2 text-sm text-right text-gray-700">{x.quantity}</td>
                        <td className="px-4 py-2 text-sm text-gray-700">
                          {x.reason}
                          {x.notes && <span className="block text-xs text-gray-400">{x.notes}</span>}
                          <span className="block text-[11px] text-gray-400">by {x.loggedByName || 'staff'}</span>
                        </td>
                        <td className="px-4 py-2 text-sm text-gray-700">{x.workerName || '—'}</td>
                        <td className="px-4 py-2 text-sm text-right font-medium text-red-600">{formatCurrency(x.value || 0)}</td>
                        {canIssueExtra && (
                          <td className="px-2 py-2 text-right">
                            <button type="button" onClick={() => undoExtra(x)} title="Undo: return it to stock"
                              className="text-xs text-gray-500 hover:text-red-600 hover:underline">Undo</button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-gray-50">
                      <td colSpan={5} className="px-4 py-2 text-sm font-semibold text-gray-700 text-right">Total extra material cost</td>
                      <td className="px-4 py-2 text-sm text-right font-bold text-red-600">{formatCurrency(jobOrder.extraMaterialsCost || 0)}</td>
                      {canIssueExtra && <td></td>}
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </div>
        )}

        {/* ── Payment Information ── */}
        <div className="mb-5 bg-white rounded-xl shadow-sm border border-gray-200 p-5">
          <h2 className="text-base font-semibold text-gray-900 mb-5 flex items-center gap-2">
            <svg className="w-5 h-5 text-[#011c72]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" />
            </svg>
            Payment Information
          </h2>

          {/* Summary Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-5">
            <div className="bg-gray-50 rounded-xl p-4 border border-gray-200 text-center">
              <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Total Amount</p>
              <p className="text-2xl font-bold text-gray-900">{formatCurrency(jobOrder.totalPrice || 0)}</p>
              {showPriceBreakdown && (
                <div className="mt-2 pt-2 border-t border-gray-200 text-xs text-gray-500 space-y-0.5 text-left">
                  <div className="flex justify-between"><span>Price</span><span>{formatCurrency(price.subtotal)}</span></div>
                  {price.discount > 0 && (
                    <div className="flex justify-between text-green-700"><span>Discount ({price.discountPercent}%)</span><span>− {formatCurrency(price.discount)}</span></div>
                  )}
                  {price.vat > 0 && (price.vatInclusive
                    ? <div className="flex justify-between"><span>Includes VAT ({price.vatPercent}%)</span><span>{formatCurrency(price.vat)}</span></div>
                    : <div className="flex justify-between"><span>VAT ({price.vatPercent}%)</span><span>+ {formatCurrency(price.vat)}</span></div>
                  )}
                </div>
              )}
            </div>
            <div className="bg-green-50 rounded-xl p-4 border border-green-100 text-center">
              <p className="text-xs font-medium text-green-600 uppercase tracking-wide mb-1">Amount Paid</p>
              <p className="text-2xl font-bold text-green-700">{formatCurrency(totalPaid)}</p>
            </div>
            <div className={`rounded-xl p-4 border text-center ${
              remainingBalance <= 0
                ? 'bg-green-50 border-green-100'
                : 'bg-red-50 border-red-100'
            }`}>
              <p className={`text-xs font-medium uppercase tracking-wide mb-1 ${
                remainingBalance <= 0 ? 'text-green-600' : 'text-red-600'
              }`}>Balance Due</p>
              <p className={`text-2xl font-bold ${
                remainingBalance <= 0 ? 'text-green-700' : 'text-red-700'
              }`}>
                {formatCurrency(remainingBalance)}
              </p>
            </div>
          </div>

          {/* Payment Status Badge */}
          <div className="flex items-center gap-3 mb-5">
            <span className={`px-3 py-1.5 text-sm font-semibold rounded-full ${
              jobOrder.paymentStatus === 'paid'
                ? 'bg-green-100 text-green-700'
                : jobOrder.paymentStatus === 'partial'
                ? 'bg-yellow-100 text-yellow-700'
                : 'bg-red-100 text-red-700'
            }`}>
              {(jobOrder.paymentStatus || 'unpaid').toUpperCase()}
            </span>
            {jobOrder.paymentStatus === 'paid' && (
              <span className="text-sm text-green-600 font-medium flex items-center gap-1">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                Fully settled
              </span>
            )}
          </div>

          {/* Payment History */}
          <div className="mb-5">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-gray-700">Payment History</h3>
              {can('payments.view') && paymentRecords.length > 0 && (
                <Link href={`/payments?jobOrderId=${jobOrder.id}`} className="text-xs font-medium text-[#011c72] hover:underline">
                  View in Payments
                </Link>
              )}
            </div>
            {loadingPayments ? (
              <div className="flex items-center justify-center py-6">
                <div className="animate-spin w-5 h-5 border-2 border-[#011c72] border-t-transparent rounded-full"></div>
              </div>
            ) : paymentRecords.length === 0 ? (
              <p className="text-sm text-gray-400 italic py-4 text-center">No payments recorded yet.</p>
            ) : (
              <div className="overflow-x-auto border border-gray-200 rounded-lg">
                <table className="w-full min-w-[500px]">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-2.5 text-left text-xs font-medium text-gray-500 uppercase">Date</th>
                      <th className="px-4 py-2.5 text-right text-xs font-medium text-gray-500 uppercase">Amount</th>
                      <th className="px-4 py-2.5 text-left text-xs font-medium text-gray-500 uppercase">Method</th>
                      <th className="px-4 py-2.5 text-left text-xs font-medium text-gray-500 uppercase">Reference</th>
                      <th className="px-4 py-2.5 text-left text-xs font-medium text-gray-500 uppercase">Recorded By</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {paymentRecords.map(record => (
                      <tr key={record.id} className="hover:bg-gray-50">
                        <td className="px-4 py-3 text-sm text-gray-600">
                          {formatDate(record.createdAt)}
                        </td>
                        <td className="px-4 py-3 text-sm font-semibold text-green-700 text-right">
                          {formatCurrency(record.amount)}
                        </td>
                        <td className="px-4 py-3 text-sm text-gray-700 capitalize whitespace-nowrap">
                          {record.paymentMethod.replace(/_/g, ' ')}
                        </td>
                        <td className="px-4 py-3 text-sm text-gray-500">
                          {record.referenceNumber || '—'}
                        </td>
                        <td className="px-4 py-3 text-sm text-gray-500">
                          {record.recordedByName || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Excess payments received on this order */}
          {excessItems.length > 0 && (
            <div className="mb-5">
              <h3 className="text-sm font-semibold text-gray-700 mb-1">Excess Payments</h3>
              <p className="text-xs text-gray-500 mb-3">
                Received beyond this order&apos;s balance. Not counted as payment until it is applied to an order.
                {!jobOrder.customerId && ' This order is not linked to a customer record, so it can only be refunded.'}
              </p>
              <ExcessPayments
                items={excessItems}
                unpaidOrders={customerUnpaid}
                canManage={canUpdatePaymentStatus}
                showSource={false}
                onChanged={() => loadExcess(jobOrder.id, jobOrder.customerId)}
              />
            </div>
          )}

          {/* Record Payment Button + Form */}
          {canUpdatePaymentStatus && !isFullySettled && (
            <div>
              {!showPaymentForm ? (
                <button
                  type="button"
                  onClick={() => setShowPaymentForm(true)}
                  className="inline-flex items-center gap-2 px-4 py-2.5 bg-[#011c72] hover:bg-[#01268c] text-white rounded-lg font-medium text-sm transition-colors"
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                  </svg>
                  Record Payment
                </button>
              ) : (
                <div className="border border-gray-200 rounded-xl p-4 bg-gray-50">
                  <h3 className="text-sm font-semibold text-gray-700 mb-4 flex items-center gap-2">
                    <svg className="w-4 h-4 text-[#011c72]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    New Payment Entry
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
                    <div {...fe.field('payment-amount')}>
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <label className="block text-xs font-medium text-gray-600">Amount (₱) *</label>
                        {/* Fills in the whole remaining balance */}
                        {remainingBalance > 0 && (
                          <button type="button" onClick={() => setNewPaymentAmount(remainingBalance.toFixed(2))}
                            className="text-xs font-medium text-[#011c72] hover:underline">
                            Pay full balance ({formatCurrency(remainingBalance)})
                          </button>
                        )}
                      </div>
                      <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm font-medium">₱</span>
                        <input
                          type="number"
                          min="0.01"
                          step="0.01"
                          value={newPaymentAmount}
                          onChange={(e) => setNewPaymentAmount(e.target.value)}
                          className="w-full pl-8 pr-3 py-2.5 rounded-lg border border-gray-300 bg-white text-gray-900 focus:ring-2 focus:ring-[#011c72] focus:border-transparent text-sm"
                          placeholder={`Balance: ${formatCurrency(remainingBalance)}`}
                        />
                      </div>
                      <FieldError message={fe.errors['payment-amount']} />
                      {newPaymentMethod !== 'cash' && parseFloat(newPaymentAmount) - remainingBalance > 0.005 && (
                        <p className="mt-1.5 text-xs text-amber-700">
                          {formatCurrency(parseFloat(newPaymentAmount) - remainingBalance)} over the balance.{' '}
                          {formatCurrency(remainingBalance)} is recorded as payment; the rest is kept as an excess
                          payment to refund or apply to another of the customer&apos;s orders.
                        </p>
                      )}
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-600 mb-1.5">Payment Method *</label>
                      <select
                        value={newPaymentMethod}
                        onChange={(e) => setNewPaymentMethod(e.target.value)}
                        className="w-full px-3 py-2.5 rounded-lg border border-gray-300 bg-white text-gray-900 focus:ring-2 focus:ring-[#011c72] focus:border-transparent text-sm"
                      >
                        {ACCEPTED_PAYMENT_METHODS.map((m) => (
                          <option key={m} value={m}>{PAYMENT_METHOD_LABELS[m]}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-600 mb-1.5">Reference Number</label>
                      <input
                        type="text"
                        value={newPaymentRef}
                        onChange={(e) => setNewPaymentRef(e.target.value)}
                        placeholder="GCash ref, check no., etc."
                        className="w-full px-3 py-2.5 rounded-lg border border-gray-300 bg-white text-gray-900 focus:ring-2 focus:ring-[#011c72] focus:border-transparent text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-600 mb-1.5">Notes</label>
                      <input
                        type="text"
                        value={newPaymentNotes}
                        onChange={(e) => setNewPaymentNotes(e.target.value)}
                        placeholder="Optional note"
                        className="w-full px-3 py-2.5 rounded-lg border border-gray-300 bg-white text-gray-900 focus:ring-2 focus:ring-[#011c72] focus:border-transparent text-sm"
                      />
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-3">
                    <button
                      type="button"
                      onClick={() => { setShowPaymentForm(false); setNewPaymentAmount(''); setNewPaymentRef(''); setNewPaymentNotes(''); }}
                      className="px-4 py-2 border border-gray-200 text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-100 transition-colors"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={recordPayment}
                      disabled={savingPayment || !newPaymentAmount || parseFloat(newPaymentAmount) <= 0}
                      className="inline-flex items-center gap-2 px-5 py-2 bg-[#011c72] hover:bg-[#01268c] text-white rounded-lg font-medium text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {savingPayment ? (
                        <>
                          <div className="animate-spin w-4 h-4 border-2 border-white border-t-transparent rounded-full"></div>
                          Saving...
                        </>
                      ) : (
                        <>
                          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                          </svg>
                          Save Payment
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {canUpdatePaymentStatus && isFullySettled && (
            <div className="flex items-center gap-2 px-4 py-3 bg-green-50 border border-green-200 rounded-lg text-sm text-green-700 font-medium">
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              This order has been fully paid.
            </div>
          )}

          {/* ── Payment Override (supervisor request -> admin approval) ── */}
          {pendingOverride ? (
            <div className="mt-4 flex items-start gap-2 px-4 py-3 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-800">
              <svg className="w-4 h-4 mt-0.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              <div>
                <p className="font-semibold">Payment override pending admin approval</p>
                <p className="text-xs mt-0.5">
                  {pendingOverride.newPaymentStatus && <>New status: <span className="font-medium">{pendingOverride.newPaymentStatus}</span>. </>}
                  {pendingOverride.newBalance != null && <>New balance: <span className="font-medium">{formatCurrency(pendingOverride.newBalance)}</span>. </>}
                  Requested {formatDate(pendingOverride.createdAt)}.
                </p>
              </div>
            </div>
          ) : canRequestOverride && (
            <div className="mt-4">
              {!showOverrideForm ? (
                <button onClick={() => { setShowOverrideForm(true); setOverrideMsg(''); }}
                  className="text-sm font-medium text-amber-700 hover:text-amber-900 inline-flex items-center gap-1.5">
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                  </svg>
                  Request payment override
                </button>
              ) : (
                <div className="border border-amber-200 rounded-lg p-4 bg-amber-50/40 space-y-3">
                  <p className="text-sm font-semibold text-amber-800">Request Payment Override</p>
                  <p className="text-xs text-amber-700">This will be sent to an administrator for approval and won&apos;t take effect until approved.</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-gray-600 mb-1">New Payment Status</label>
                      <select value={overrideStatus} onChange={e => setOverrideStatus(e.target.value)}
                        className="w-full px-3 py-2 rounded-lg border border-gray-300 bg-white text-gray-900 text-sm focus:ring-2 focus:ring-amber-400 focus:border-transparent">
                        <option value="">— No change —</option>
                        <option value="unpaid">Unpaid</option>
                        <option value="partial">Partial</option>
                        <option value="paid">Paid</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-600 mb-1">New Balance (optional)</label>
                      <input type="number" min="0" step="0.01" value={overrideBalance}
                        onChange={e => setOverrideBalance(e.target.value)} placeholder="Leave blank to keep"
                        className="w-full px-3 py-2 rounded-lg border border-gray-300 bg-white text-gray-900 text-sm focus:ring-2 focus:ring-amber-400 focus:border-transparent" />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">Reason</label>
                    <textarea value={overrideReason} onChange={e => setOverrideReason(e.target.value)} rows={2}
                      placeholder="Why is this override needed?"
                      className="w-full px-3 py-2 rounded-lg border border-gray-300 bg-white text-gray-900 text-sm focus:ring-2 focus:ring-amber-400 focus:border-transparent resize-none" />
                  </div>
                  {overrideMsg && <p className="text-xs text-red-600">{overrideMsg}</p>}
                  <div className="flex items-center gap-2">
                    <button onClick={submitOverride} disabled={submittingOverride}
                      className="px-4 py-2 rounded-lg text-sm font-semibold bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50">
                      {submittingOverride ? 'Submitting…' : 'Submit for Approval'}
                    </button>
                    <button onClick={() => { setShowOverrideForm(false); setOverrideMsg(''); }}
                      className="px-4 py-2 rounded-lg text-sm font-medium bg-white border border-gray-300 text-gray-700 hover:bg-gray-50">
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* ── Delivery (completed / delivered): schedule it or follow it ── */}
        {DELIVERY_ENABLED && <JobOrderDelivery jobOrderId={jobOrder.id} jobOrderStatus={jobOrder.status} />}

        {/* ── Job Financial Summary (completed / delivered only) ── */}
        {/* Includes what each worker was paid, so only for those who see labor costs */}
        {seesLaborCost && (jobOrder.status === 'completed' || jobOrder.status === 'delivered') && (
          <div className="mb-5 bg-white rounded-xl shadow-sm border border-gray-200 p-5">
            <div className="flex items-center justify-between mb-5">
              <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
                <svg className="w-5 h-5 text-[#011c72]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                </svg>
                Job Financial Summary
              </h2>
              <span className={`px-3 py-1 text-sm font-bold rounded-full ${
                isProfit
                  ? 'bg-green-100 text-green-700'
                  : 'bg-red-100 text-red-700'
              }`}>
                {isProfit ? 'PROFITABLE' : 'AT A LOSS'}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              {/* Left: Expense Breakdown */}
              <div className="bg-gray-50 rounded-xl p-5 border border-gray-200">
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-4">
                  Actual Expense Breakdown
                </h3>

                {/* Materials */}
                {itemBreakdown.some(i => i.lineMaterialCost > 0) && (
                  <div className="mb-4">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-blue-600 mb-2">
                      <span className="w-2 h-2 rounded-full bg-blue-500 inline-block"></span>
                      Materials
                    </p>
                    <div className="space-y-1">
                      {itemBreakdown.filter(i => i.lineMaterialCost > 0).map((item, idx) => {
                        const inv = item.materialId
                          ? inventoryMaterials.find(m => m.id === item.materialId)
                          : null;
                        const color = inv?.color || '';
                        const pattern = inv?.pattern || '';
                        const detail = [color, pattern].filter(Boolean).join(' · ');
                        return (
                          <div key={idx} className="flex justify-between items-start text-sm py-1.5 border-b border-gray-200 last:border-0">
                            <div className="truncate pr-2">
                              <span className="text-gray-800 font-medium">{item.name || `Item ${idx + 1}`}</span>
                              {detail && (
                                <span className="block text-xs text-gray-400">{detail}</span>
                              )}
                              <span className="block text-xs text-gray-400">Qty: {item.quantity}</span>
                            </div>
                            <span className="text-gray-700 shrink-0 font-medium">{formatCurrency(item.lineMaterialCost)}</span>
                          </div>
                        );
                      })}
                    </div>
                    <div className="flex justify-between items-center mt-2 pt-1">
                      <span className="text-xs font-semibold text-blue-600">Materials Subtotal</span>
                      <span className="text-sm font-bold text-blue-700">{formatCurrency(materialSubtotal)}</span>
                    </div>
                  </div>
                )}

                {/* Labor */}
                {SHOW_LABOR_PAY && itemBreakdown.some(i => i.lineLaborCost > 0) && (
                  <div className="mb-4">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-[#011c72] mb-2">
                      <span className="w-2 h-2 rounded-full bg-[#011c72] inline-block"></span>
                      Labor
                    </p>
                    <div className="space-y-1">
                      {itemBreakdown.filter(i => i.lineLaborCost > 0).map((item, idx) => (
                        <div key={idx} className="flex justify-between items-center text-sm py-1 border-b border-gray-200 last:border-0">
                          <span className="text-gray-700 truncate pr-2">
                            {item.name || `Task ${idx + 1}`}
                            {item.workerName && (
                              <span className="text-xs text-gray-400 ml-1">({item.workerName})</span>
                            )}
                            <span className="text-xs text-gray-400 ml-1">× {item.quantity}</span>
                          </span>
                          <span className="text-gray-700 shrink-0">
                            {formatCurrency(item.lineLaborCost)}
                            <span className={`block text-[10px] text-right ${item.hasActualLabor ? 'text-green-700' : 'text-gray-400'}`}>
                              {item.hasActualLabor ? 'paid' : 'estimate'}
                            </span>
                          </span>
                        </div>
                      ))}
                    </div>
                    <div className="flex justify-between items-center mt-2 pt-1">
                      <span className="text-xs font-semibold text-[#011c72]">Labor Subtotal</span>
                      <span className="text-sm font-bold text-[#011c72]">{formatCurrency(laborSubtotal)}</span>
                    </div>
                  </div>
                )}

                {/* Other expenses */}
                {expenseSubtotal > 0 && (
                  <div className="mb-4">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-amber-700 mb-2">
                      <span className="w-2 h-2 rounded-full bg-amber-500 inline-block"></span>
                      Other Expenses
                    </p>
                    <div className="space-y-1">
                      {itemBreakdown.filter(i => i.lineExpenseCost > 0).map((item, idx) => (
                        <div key={idx} className="flex justify-between items-center text-sm py-1 border-b border-gray-200 last:border-0">
                          <span className="text-gray-700 truncate pr-2">
                            {item.name || `Expense ${idx + 1}`}
                            <span className="text-xs text-gray-400 ml-1">× {item.quantity}</span>
                          </span>
                          <span className="text-gray-700 shrink-0">{formatCurrency(item.lineExpenseCost)}</span>
                        </div>
                      ))}
                    </div>
                    <div className="flex justify-between items-center mt-2 pt-1">
                      <span className="text-xs font-semibold text-amber-700">Expenses Subtotal</span>
                      <span className="text-sm font-bold text-amber-700">{formatCurrency(expenseSubtotal)}</span>
                    </div>
                  </div>
                )}

                {itemBreakdown.length === 0 && (
                  <p className="text-sm text-gray-400 italic mb-4">No items recorded.</p>
                )}

                <div className="flex justify-between items-center pt-2 border-t-2 border-gray-300">
                  <span className="text-sm font-bold text-gray-900">Total Expenses</span>
                  <span className="text-xl font-bold text-gray-900">{formatCurrency(actualExpenses)}</span>
                </div>
              </div>

              {/* Right: Price Comparison & Profit/Loss */}
              <div className="space-y-3">
                {/* Estimated vs Final comparison */}
                <div className="bg-gray-50 rounded-xl p-5 border border-gray-200">
                  <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-4">
                    Estimated vs. Final Price
                  </h3>
                  <div className="space-y-3">
                    <div className="flex justify-between items-center py-2 border-b border-gray-200">
                      <span className="text-sm text-gray-600">Estimated Cost</span>
                      <span className="text-sm font-semibold text-gray-700">{formatCurrency(estimatedCostQuoted)}</span>
                    </div>
                    <div className="flex justify-between items-center py-2 border-b border-gray-200">
                      <span className="text-sm text-gray-600">Final Price Charged</span>
                      <span className="text-sm font-semibold text-gray-900">{formatCurrency(finalPrice)}</span>
                    </div>
                    <div className="flex justify-between items-center pt-1">
                      <span className="text-sm font-medium text-gray-700">Variance</span>
                      <span className={`text-sm font-bold ${priceDiff >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                        {priceDiff >= 0 ? '+' : ''}{formatCurrency(priceDiff)}
                        <span className="text-xs ml-1 font-medium opacity-80">
                          ({priceDiff >= 0 ? '+' : ''}{priceDiffPct.toFixed(1)}%)
                        </span>
                      </span>
                    </div>
                  </div>
                </div>

                {/* Profit/Loss card */}
                <div className={`rounded-xl p-5 border-2 ${
                  isProfit
                    ? 'bg-green-50 border-green-200'
                    : 'bg-red-50 border-red-200'
                }`}>
                  <div className="flex items-center justify-between mb-2">
                    <span className={`text-xs font-semibold uppercase tracking-wider ${isProfit ? 'text-green-600' : 'text-red-600'}`}>
                      {isProfit ? 'Gross Profit' : 'Net Loss'}{!SHOW_LABOR_PAY && ' (before labor)'}
                    </span>
                    <svg className={`w-5 h-5 ${isProfit ? 'text-green-500' : 'text-red-500'}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      {isProfit
                        ? <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6" />
                        : <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 17h8m0 0V9m0 8l-8-8-4 4-6-6" />
                      }
                    </svg>
                  </div>
                  <div className="flex items-end gap-3">
                    <span className={`text-3xl font-bold ${isProfit ? 'text-green-700' : 'text-red-700'}`}>
                      {isProfit ? '' : '-'}{formatCurrency(Math.abs(grossProfit))}
                    </span>
                    <span className={`text-base font-semibold mb-0.5 ${isProfit ? 'text-green-600' : 'text-red-600'}`}>
                      ({isProfit ? '+' : '-'}{Math.abs(profitMarginPct).toFixed(1)}%)
                    </span>
                  </div>
                  <p className={`text-xs mt-2 ${isProfit ? 'text-green-600' : 'text-red-600'}`}>
                    {isProfit
                      ? `Revenue of ${formatCurrency(revenue)} minus ${formatCurrency(actualExpenses)} in expenses`
                      : `Expenses of ${formatCurrency(actualExpenses)} exceeded revenue of ${formatCurrency(revenue)}`
                    }
                    {price.vat > 0 && ` (revenue excludes ${formatCurrency(price.vat)} VAT)`}
                  </p>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ── Bottom Actions ── */}
        <div className="no-print flex flex-wrap gap-3">
          <button
            onClick={printInvoice}
            className="inline-flex items-center gap-2 px-4 py-2 bg-white border border-gray-200 hover:border-[#011c72] text-gray-700 rounded-lg font-medium text-sm transition-colors"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
            </svg>
            Print Invoice
          </button>
          {/* A completed order's materials have been used, so it can't be cancelled */}
          {canEditParts && !['cancelled', 'delivered', 'completed'].includes(jobOrder.status) && (
            <button
              onClick={() => updateStatus('cancelled')}
              disabled={updating}
              className="inline-flex items-center gap-2 px-4 py-2 bg-red-50 border border-red-200 hover:bg-red-100 text-red-600 rounded-lg font-medium text-sm transition-colors disabled:opacity-50"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
              Cancel Order
            </button>
          )}
        </div>

        {/* ── PRINT INVOICE (hidden on screen via CSS + inline style). Rendered under
             <body> so printing can drop the rest of the page (see globals.css).
             Receipt-style layout: one narrow centered column, dashed dividers, no boxes.
             Totals and payment transactions come from the live payment records, so a
             newly recorded payment shows up on the invoice straight away. ── */}
        {createPortal((() => {
          const divider: React.CSSProperties = { borderTop:'1px dashed #000', margin:'6px 0' };
          const heading: React.CSSProperties = { fontSize:'7pt', fontWeight:700, textTransform:'uppercase', letterSpacing:'0.6px', color:'#444', marginBottom:'2px' };
          const row: React.CSSProperties = { display:'flex', justifyContent:'space-between', alignItems:'baseline', gap:'10px' };
          const vehicle = jobOrder.vehicleInfo;
          const car = vehicle ? [vehicle.make, vehicle.model].filter(Boolean).join(' ') : '';
          const paidUp = isFullySettled;
          const invoicePayments = [...paymentRecords].sort(
            (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
          const materialLines = itemBreakdown.filter(item => item.category === 'material' && item.name && item.unitPrice + item.materialCostPerUnit > 0);
          // Materials at their price × quantity; "Services & Markup" is the rest of the
          // price before VAT and discount, so the lines always add up
          const unitOf = (item: typeof materialLines[number]) => item.unitPrice || item.materialCostPerUnit;
          const materialsTotal = materialLines.reduce((sum, item) => sum + item.quantity * unitOf(item), 0);
          // The price before any discount, with VAT, split into before-VAT and VAT
          // (older orders had VAT added on top: their pre-discount price is before VAT)
          const hasVat = price.vat > 0;
          const fullPrice = vatBreakdown(price.discount > 0
            ? (price.vatInclusive ? price.subtotal : Math.round(price.subtotal * (1 + price.vatPercent / 100) * 100) / 100)
            : (jobOrder.totalPrice || 0), price.vatPercent);
          const num = (n: number, digits = 2) => n.toLocaleString('en-PH', { maximumFractionDigits: digits });
          const infoRow = (name: string, val: React.ReactNode) => (
            <div style={row}>
              <span style={{color:'#444', whiteSpace:'nowrap'}}>{name}</span>
              <span style={{fontWeight:700, textAlign:'right', wordBreak:'break-word'}}>{val}</span>
            </div>
          );
          const amountRow = (name: string, amount: string, strong = false) => (
            <div style={{...row, fontWeight: strong ? 900 : 400, fontSize: strong ? '10.5pt' : '9pt', padding:'1px 0'}}>
              <span>{name}</span>
              <span style={{whiteSpace:'nowrap'}}>{amount}</span>
            </div>
          );
          return (
        <div id="print-invoice" style={{display:'none', fontFamily:'Arial,Helvetica,sans-serif', color:'#000', fontSize:'9pt', lineHeight:'1.4', maxWidth:'none', margin:'0', padding:'0'}}>
          <div style={{maxWidth:'110mm', margin:'0 auto'}}>

            {/* Shop header + form title */}
            <div style={{textAlign:'center'}}>
              <div style={{fontSize:'14pt', fontWeight:900, letterSpacing:'1px', textTransform:'uppercase'}}>Seatmakers Avenue</div>
              <div style={{fontSize:'7.5pt', color:'#444'}}>Premium Automotive Upholstery &amp; Custom Seat Covers</div>
              <div style={{fontSize:'7.5pt'}}>{jobOrder.branchName}</div>
              <div style={{marginTop:'5px', fontSize:'11pt', fontWeight:900, letterSpacing:'3px'}}>INVOICE</div>
            </div>

            <div style={divider} />

            {/* Order details: J.O#, date, customer, car, year, services */}
            {infoRow('J.O#', jobOrder.jobOrderId)}
            {infoRow('Date', formatDate(jobOrder.createdAt))}
            {infoRow('Customer', jobOrder.customerName || '—')}
            {infoRow('Car', car || '—')}
            {infoRow('Yr', vehicle?.year || '—')}
            {jobOrder.description && (
              <div style={{marginTop:'2px'}}>
                <span style={{color:'#444'}}>Services: </span>
                <span>{jobOrder.description}</span>
              </div>
            )}

            <div style={divider} />

            {/* Items (customer copy: no internal costs, labor rates or workers) */}
            {/* Items as a table: Description | Price | Qty | Total, thin rules between rows */}
            {(() => {
              const th: React.CSSProperties = { ...heading, padding:'3px 4px', borderBottom:'1px solid #999', marginBottom:0 };
              const td: React.CSSProperties = { padding:'4px', borderBottom:'1px solid #ddd', verticalAlign:'top' };
              const num2: React.CSSProperties = { ...td, textAlign:'right', whiteSpace:'nowrap' };
              return (
                <table style={{width:'100%', borderCollapse:'collapse', fontSize:'8.5pt'}}>
                  <thead>
                    <tr>
                      <th style={{...th, textAlign:'left'}}>Description</th>
                      <th style={{...th, textAlign:'right'}}>Price</th>
                      <th style={{...th, textAlign:'center'}}>Qty</th>
                      <th style={{...th, textAlign:'right'}}>Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {materialLines.map((item, i) => (
                      <tr key={i}>
                        <td style={{...td, wordBreak:'break-word'}}>{item.name}</td>
                        <td style={num2}>{formatCurrency(unitOf(item))}</td>
                        <td style={{...num2, textAlign:'center'}}>{num(item.quantity, 4)}</td>
                        <td style={num2}>{formatCurrency(item.quantity * unitOf(item))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              );
            })()}

            <div style={divider} />

            {/* Amounts */}
            <div style={{breakInside:'avoid'}}>
              {/* Materials, then the service fee (the rest of the price before VAT), the
                  VAT, and the price with VAT. A discount comes off that VAT-inclusive price,
                  as on step 5 of the New Job Order form, so both show the same discount. */}
              {/* Materials and the service fee (before VAT), the customer discount off
                  them, then the subtotal before VAT, the VAT on it and the total due.
                  The discount is the difference, so every line adds up to the total. */}
              {materialsTotal > 0 && (<>
                {amountRow('Materials Total', formatCurrency(materialsTotal))}
                {amountRow('Service Fee', formatCurrency(fullPrice.net - materialsTotal))}
              </>)}
              {price.discount > 0 && amountRow(`Discount (${num(price.discountPercent)}%)`, `-${formatCurrency(fullPrice.net - price.net)}`)}
              {amountRow(hasVat ? 'Subtotal (VAT Excl.)' : 'Subtotal', formatCurrency(price.net), true)}
              {hasVat && amountRow('VAT', formatCurrency(price.vat))}
              {amountRow(hasVat ? 'Total Amount Due (VAT Incl.)' : 'Total Amount Due',
                formatCurrency(jobOrder.totalPrice || 0), true)}

              {/* Payment transactions, in the same block as the amounts */}
              <div style={{...heading, marginTop:'5px'}}>Payments</div>
              {invoicePayments.length === 0 ? (
                totalPaid > 0 ? (
                  <div style={{...row, padding:'1px 0'}}><span>Down payment</span><span style={{whiteSpace:'nowrap'}}>{formatCurrency(totalPaid)}</span></div>
                ) : (
                  <div style={{textAlign:'center', color:'#444', padding:'2px 0'}}>No payments recorded yet.</div>
                )
              ) : invoicePayments.map(record => (
                <div key={record.id} style={{...row, padding:'1px 0'}}>
                  <span>
                    {formatDate(record.createdAt)} · <span style={{textTransform:'capitalize'}}>{record.paymentMethod.replace(/_/g, ' ')}</span>
                  </span>
                  <span style={{whiteSpace:'nowrap'}}>{formatCurrency(record.amount)}</span>
                </div>
              ))}

              {/* Summary */}
              <div style={{borderTop:'1px dashed #000', marginTop:'4px', paddingTop:'3px'}} />
              {amountRow('Amount Paid:', formatCurrency(totalPaid))}
              {amountRow(paidUp ? 'Fully Paid' : 'Balance Due', formatCurrency(remainingBalance), true)}
            </div>

            <div style={divider} />
            <div style={{textAlign:'center', fontSize:'7.5pt', color:'#444'}}>Thank you for your business!</div>

          </div>
        </div>
          );
        })(), document.body)}

        {/* Issue extra materials */}
        {showExtra && (
          <ExtraMaterialDialog
            jobOrderId={jobOrder.id} jobOrderRef={jobOrder.jobOrderId} workers={managedWorkers}
            onClose={() => setShowExtra(false)}
            onSaved={async () => {
              setShowExtra(false);
              setExtraMsg('Extra material recorded. It was taken from stock and added to this job\'s actual cost.');
              await reloadJobOrder();
            }}
          />
        )}
        {confirmDialog}

      </main>
    </div>
  );
}
