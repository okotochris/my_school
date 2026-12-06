const{ mongoose} = require('mongoose');

const profile = new mongoose.Schema({
    schoolName:{
        type: String,
        require: true,
        
        unique: true
    },
    schoolEmail:{
        type: String,
        require: true,
        trim: true,
        unique: true
    },
    fees:{
        type: Number,
        default: 0,
    },
    address:{
        type: String,
        require: true,
        trim: true
    },
    image:{
        logo:String,
        public_id:String
    },
    phone:{
        type: String,
        require: true,
    },
    resultTemplate:{
        type:String,
        default:'template-1'
    },
    nurseryCertificateTemplate:{
        type:String,
        default:'template-3'
    },
    basicCertificateTemplate:{
        type:String,
        default:'template-3'
    },
    headTeacher:{
        name:String,
        signature:String,
        public_id:String,
    },
    state:String,
    motto:String,
}, {timestamp: true})


const schoolPfofile = mongoose.model( 'schoolPfofile', profile);
module.exports = schoolPfofile;