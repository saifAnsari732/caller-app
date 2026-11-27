const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Followup = require('../models/Followup');
const Lead = require('../models/Lead');
const User = require('../models/User');
const { authenticateToken } = require('../middleware/auth');

function toLocalDateStr(d) {
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return '';
  const yyyy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function toLocalTimeStr(d) {
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return '10:00';
  return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

function normalizePriority(p) {
  if (!p) return 'Medium';
  const s = String(p).toLowerCase();
  if (s === 'high') return 'High';
  if (s === 'low') return 'Low';
  return 'Medium';
}

// 1. Get Followups grouped by Today, Tomorrow, This Week, Upcoming, Overdue (Requirement 6)
router.get('/', authenticateToken, async (req, res) => {
  try {
    const isTelecaller = req.user.role === 'telecaller';
    const isTeamLeader = req.user.role === 'team_leader' || req.user.role === 'manager';
    const clientDate = req.query.todayDate || toLocalDateStr(new Date());

    // Compute Tomorrow & This Week date strings
    const tomDate = new Date();
    tomDate.setDate(tomDate.getDate() + 1);
    const tomorrowStr = toLocalDateStr(tomDate);

    const weekEndDate = new Date();
    weekEndDate.setDate(weekEndDate.getDate() + 7);
    const weekEndStr = toLocalDateStr(weekEndDate);

    const filter = {
      completed: { $ne: true },
      status: { $ne: 'completed' }
    };

    if (isTelecaller) {
      const uid = mongoose.Types.ObjectId.isValid(req.user.id)
        ? new mongoose.Types.ObjectId(req.user.id)
        : req.user.id;
      filter.$or = [{ caller: uid }, { telecaller_id: uid }];
    } else if (isTeamLeader) {
      const teamMembers = await User.find({
        $or: [{ team_leader_id: req.user.id }, { _id: req.user.id }]
      }).select('_id').lean();
      const memberIds = teamMembers.map(m => m._id);
      filter.$or = [{ caller: { $in: memberIds } }, { telecaller_id: { $in: memberIds } }];
    }

    const followups = await Followup.find(filter)
      .populate('lead', 'name mobile alternate_mobile city priority lead_id product_interest')
      .populate('caller', 'name')
      .sort({ date: 1, scheduled_date: 1, time: 1 })
      .limit(300)
      .lean();

    const missingLeadIds = followups.filter(f => !f.lead && f.lead_id).map(f => f.lead_id);
    const missingCallerIds = followups.filter(f => !f.caller && f.telecaller_id).map(f => f.telecaller_id);

    const [legacyLeads, legacyCallers] = await Promise.all([
      missingLeadIds.length > 0
        ? Lead.find({ _id: { $in: missingLeadIds } }).select('name mobile alternate_mobile city priority lead_id product_interest').lean()
        : [],
      missingCallerIds.length > 0
        ? User.find({ _id: { $in: missingCallerIds } }).select('name').lean()
        : []
    ]);

    const legacyLeadMap = new Map(legacyLeads.map(l => [String(l._id), l]));
    const legacyCallerMap = new Map(legacyCallers.map(u => [String(u._id), u]));

    const today = [];
    const tomorrow = [];
    const thisWeek = [];
    const upcoming = [];
    const overdue = [];
    const completed = [];

    followups.forEach(item => {
      const leadDoc = item.lead || (item.lead_id ? legacyLeadMap.get(String(item.lead_id)) : null);
      const callerDoc = item.caller || (item.telecaller_id ? legacyCallerMap.get(String(item.telecaller_id)) : null);
      const resolvedDate = item.date || (item.scheduled_date ? toLocalDateStr(item.scheduled_date) : clientDate);
      const resolvedTime = item.time || (item.scheduled_date ? toLocalTimeStr(item.scheduled_date) : '10:00');
      const isDone = item.completed === true || item.status === 'completed';

      const normalized = {
        ...item,
        lead: leadDoc?._id || item.lead_id || item.lead,
        date: resolvedDate,
        time: resolvedTime,
        lead_name: leadDoc?.name || 'Lead',
        lead_mobile: leadDoc?.mobile || '',
        lead_alt: leadDoc?.alternate_mobile || '',
        lead_city: leadDoc?.city || '',
        lead_priority: leadDoc?.priority || 'Normal',
        lead_product: leadDoc?.product_interest || '',
        lead_code: leadDoc?.lead_id || '',
        caller_name: callerDoc?.name || 'Telecaller',
        id: item._id,
        reason: item.reason || 'Follow-up Call',
        priority: normalizePriority(item.priority)
      };

      if (isDone) {
        completed.push(normalized);
      } else if (resolvedDate < clientDate) {
        normalized.isOverdue = true;
        overdue.push(normalized);
      } else if (resolvedDate === clientDate) {
        today.push(normalized);
      } else {
        if (resolvedDate === tomorrowStr) {
          tomorrow.push(normalized);
        }
        if (resolvedDate <= weekEndStr) {
          thisWeek.push(normalized);
        }
        upcoming.push(normalized);
      }
    });

    res.json({
      today,
      tomorrow,
      thisWeek,
      upcoming,
      overdue,
      completed
    });
  } catch (error) {
    console.error('Followups fetch error:', error);
    res.status(500).json({ error: 'Database error fetching follow-ups' });
  }
});

// 2. Create a Follow-up
router.post('/', authenticateToken, async (req, res) => {
  try {
    const { lead_id, date, time, notes, reason, priority } = req.body;
    const caller_id = req.user.id;

    if (!lead_id || !date || !time) {
      return res.status(400).json({ error: 'lead_id, date, and time are required' });
    }

    const followup = new Followup({
      lead: lead_id,
      caller: caller_id,
      date,
      time,
      notes: notes || '',
      reason: reason || 'Scheduled follow-up',
      priority: priority || 'Medium',
      completed: false
    });
    await followup.save();

    // Update lead status to Follow Up / Callback if it isn't already set
    const lead = await Lead.findById(lead_id);
    if (lead && lead.status === 'Assigned') {
      lead.status = 'Follow Up';
      await lead.save();
    }

    res.status(201).json({ 
      message: 'Follow-up created successfully',
      followupId: followup._id
    });
  } catch (error) {
    console.error('Followup creation error:', error);
    res.status(500).json({ error: 'Database error creating follow-up' });
  }
});

// 3. Mark Follow-up as Completed
router.patch('/:id/complete', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const isTelecaller = req.user.role === 'telecaller';

    const filter = { _id: id };
    if (isTelecaller) {
      const uid = mongoose.Types.ObjectId.isValid(req.user.id)
        ? new mongoose.Types.ObjectId(req.user.id)
        : req.user.id;
      filter.$or = [{ caller: uid }, { telecaller_id: uid }];
    }

    const followup = await Followup.findOneAndUpdate(
      filter,
      { $set: { completed: true, status: 'completed' } },
      { new: true }
    );
    if (!followup) return res.status(404).json({ error: 'Follow-up not found or access denied' });

    res.json({ message: 'Follow-up marked as completed' });
  } catch (error) {
    console.error('Followup completion error:', error);
    res.status(500).json({ error: 'Database error completing follow-up' });
  }
});

module.exports = router;
