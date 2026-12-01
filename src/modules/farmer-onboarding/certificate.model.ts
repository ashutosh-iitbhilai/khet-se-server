import { Schema, model, type Types } from 'mongoose';
import { jsonTransform } from '../../models/common';
import { workflowField, type WorkflowState } from '../../core/workflow';
import { certificateWorkflow, type CertificateState } from './definitions';

/** A farmer's certificate (organic today; other kinds later). Verified independently of the farmer and farms. */
export interface ICertificate {
  _id: Types.ObjectId;
  farmer: Types.ObjectId;
  user: Types.ObjectId;
  kind: 'organic';
  number?: string;
  issuer?: string;
  issuedOn?: Date;
  validUntil?: Date;
  /** Evidence documents, newest last. Bounded: replacements supersede, they don't pile up. */
  documents: Types.ObjectId[];
  workflow: WorkflowState<CertificateState>;
  createdAt: Date;
  updatedAt: Date;
}

const certificateSchema = new Schema<ICertificate>(
  {
    farmer: { type: Schema.Types.ObjectId, ref: 'Farmer', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: ['organic'], required: true, default: 'organic' },
    number: { type: String, trim: true, maxlength: 80 },
    issuer: { type: String, trim: true, maxlength: 120 },
    issuedOn: Date,
    validUntil: Date,
    documents: {
      type: [{ type: Schema.Types.ObjectId, ref: 'Document' }],
      default: [],
      validate: { validator: (v: unknown[]) => v.length <= 5, message: 'At most 5 documents per certificate' },
    },
    workflow: workflowField(certificateWorkflow),
  },
  { timestamps: true, toJSON: jsonTransform },
);
certificateSchema.index({ farmer: 1, kind: 1 }, { unique: true });
// Expiry job: verified certificates past their date.
certificateSchema.index({ 'workflow.state': 1, validUntil: 1 });

export const Certificate = model<ICertificate>('Certificate', certificateSchema, 'certificates');
